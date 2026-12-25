#!/usr/bin/env bun
// Builds a deterministic sparse eMMC raw disk image for the AD5M Pro twin.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  chmodSync, closeSync, copyFileSync, existsSync, ftruncateSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readlinkSync, readSync, renameSync, rmSync, type Stats, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { options, run, UsageError } from './args.ts';
import { byText, dataRanges, pread } from './fsmap.ts';
import * as geo from './geometry.ts';
import { type Member, readPacked, readTar, TAR_END, tarHeader, writeAll } from './tar.ts';

const COPY_CHUNK_SIZE = 4 * 1024 * 1024;
const TOOL_LIMIT_MS = 20 * 60_000;

// Neutral twin identity.
const NEUTRAL_SERIAL = 'AD5MTWIN0001';
const NEUTRAL_NAME = 'AD5M Twin';
const NEUTRAL_LAN_CODE = '00000000';
const NEUTRAL_LANGUAGE = 'english';
const NEUTRAL_MAC_ADDR = '02:ad:5e:00:00:01'; // locally administered unicast MAC

// Files in a community factory dump that may contain personal or unit data.
const PERSONAL_EXACT_PATHS: ReadonlySet<string> = new Set([
  'etc/MAC',
  'etc/random-seed',
  'etc/wpa_supplicant.conf',
  'etc/wifi/wpa_supplicant.conf',
  'etc/wifi/wpa_supplicant_src.conf',
  'etc/wifi/wpa_supplicant_overlay.conf',
  'etc/wifi/hostapd.conf',
  'etc/shadow-',
  'etc/passwd-',
  'opt/private.pem',
  'opt/key.priv',
  'opt/key.pub',
  // Note added by whoever published the community dump.
  'THIS_IS_NOT_YOUR_ROOT_FILESYSTEM',
]);

// Mount points a dump made with tar --one-file-system lacks. The kernel mounts
// devtmpfs on /dev before init runs, so /dev must be in the image. inittab
// creates /dev/pts and /dev/shm again inside that devtmpfs.
const RUNTIME_DIRS = [['proc', 0o755], ['sys', 0o755], ['dev', 0o755], ['dev/pts', 0o755], ['dev/shm', 0o1777], ['tmp', 0o1777]] as const;
// Directories the firmware needs besides the mount points in /etc/fstab. p7 is
// mounted on /data by the stock init scripts.
export const REQUIRED_DIRS = ['proc', 'sys', 'dev', 'tmp', 'data', 'mnt', 'run', 'root'] as const;

const sha256 = (data: Uint8Array): string => new Bun.CryptoHasher('sha256').update(data).digest('hex');

export function sha256File(path: string): string {
  const hash = new Bun.CryptoHasher('sha256');
  const chunk = Buffer.allocUnsafe(COPY_CHUNK_SIZE);
  const fd = openSync(path, 'r');
  try {
    for (let n; (n = readSync(fd, chunk)); ) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/** A tar or rootfs path without leading "./" or "/", dots kept. */
export const normRel = (name: string): string => name.split('/').filter((p) => p !== '' && p !== '.').join('/');

const lstat = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });
/** Follows links; undefined for one that leads nowhere. */
function stat(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** Where `path` leads through all links, also if its end does not exist. */
function realPath(path: string): string {
  const todo = resolve(path).split('/').filter(Boolean).reverse();
  let at = '/';
  let links = 0;
  while (todo.length) {
    const part = todo.pop()!;
    if (part === '.') continue;
    if (part === '..') {
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    if (!lstat(next)?.isSymbolicLink()) {
      at = next;
      continue;
    }
    if (++links > 40) throw new Error(`Too many links: ${path}`);
    const target = readlinkSync(next);
    if (target.startsWith('/')) at = '/';
    todo.push(...target.split('/').filter(Boolean).reverse());
  }
  return at;
}

export interface Meta { mode: number; uid: number; gid: number }

/**
 * A rootfs being assembled, with the ownership the image must carry.
 *
 * The staging tree is written by an unprivileged user, so owner and mode live
 * in `meta`. Paths without an entry are 0:0 with their on-disk mode. `special`
 * holds device nodes and FIFOs, which need root to create and therefore go
 * straight from the source tar to the image tar.
 */
export class Staging {
  readonly meta = new Map<string, Meta>();
  readonly special = new Map<string, Member>();

  constructor(readonly root: string) {}

  private inside(path: string): boolean {
    const root = realPath(this.root);
    return path === root || path.startsWith(`${root}/`);
  }

  /** The place of `rel` inside the tree, without following a final symlink. */
  target(rel: string): string {
    // Not join(): it would resolve ".." before the links are looked at.
    const cut = rel.lastIndexOf('/');
    const name = rel.slice(cut + 1);
    const parent = this.real(cut < 0 ? '' : rel.slice(0, cut));
    if (!this.inside(parent) || name === '..' || name === '') throw new Error(`Path leaves the staging tree: ${rel}`);
    return `${parent}/${name}`;
  }

  /** As realPath(), step by step, so that a link before ".." is followed. */
  private real(rel: string): string {
    let at = realPath(this.root);
    for (const part of rel.split('/').filter(Boolean)) at = part === '..' ? dirname(at) : realPath(`${at}/${part}`);
    return at;
  }

  /** The regular file at `rel`, or null. A link may lead to one inside the tree only. */
  source(rel: string): string | null {
    const path = this.real(rel);
    if (!this.inside(path)) throw new Error(`Link leaves the staging tree: ${rel}`);
    return stat(path)?.isFile() ? path : null;
  }

  dropTree(rel: string): void {
    const path = this.target(rel);
    if (stat(path)) {
      if (lstat(path)?.isSymbolicLink()) throw new Error(`${rel} is a link, not a directory`);
      rmSync(path, { recursive: true });
    }
    for (const table of [this.meta, this.special]) for (const key of [...table.keys()]) if (key === rel || key.startsWith(`${rel}/`)) table.delete(key);
  }

  /**
   * Writes a root-owned file. Like cp, keeps the mode of a replaced file and
   * adds the execute bits of the new one. A file that did not exist gets the
   * updater's umask of 022.
   */
  install(data: Uint8Array, rel: string, newMode: number): void {
    const path = this.target(rel);
    mkdirSync(dirname(path), { recursive: true });
    const old = lstat(path);
    const mode = old?.isFile() ? (this.meta.get(rel)?.mode ?? old.mode & 0o7777) | (newMode & 0o111) : newMode & ~0o022;
    if (old) unlinkSync(path); // never write through a hard link or symlink
    writeFileSync(path, data);
    chmodSync(path, mode | 0o600);
    this.meta.set(rel, { mode, uid: 0, gid: 0 });
    this.special.delete(rel);
  }

  /** Writes the tree as a sorted tar with fixed times for mke2fs -d. */
  writeTar(out: string): void {
    const names: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        names.push(prefix + entry.name);
        if (entry.isDirectory()) walk(join(dir, entry.name), `${prefix}${entry.name}/`);
      }
    };
    walk(this.root, '');
    /** First name of a file with several, by its inode. */
    const first = new Map<number, string>();
    const fd = openSync(out, 'w');
    try {
      for (const name of [...new Set([...names, ...this.special.keys()])].sort(byText)) {
        if (name === 'lost+found') continue; // mke2fs creates it
        const special = this.special.get(name);
        if (special) {
          const { mode, uid, gid, major, minor, kind } = special;
          if (kind === 'other') throw new Error(`Unsupported file type: ${name}`);
          writeAll(fd, tarHeader({ name, kind, mode, uid, gid, major, minor }, geo.SOURCE_DATE_EPOCH));
          continue;
        }
        const path = join(this.root, name);
        const info = lstatSync(path);
        const owned = { name, ...(this.meta.get(name) ?? { mode: info.mode & 0o7777, uid: 0, gid: 0 }) };
        const known = info.nlink > 1 && info.isFile() ? first.get(info.ino) : undefined;
        if (known !== undefined) {
          writeAll(fd, tarHeader({ ...owned, kind: 'link', target: known }, geo.SOURCE_DATE_EPOCH));
        } else if (info.isSymbolicLink()) {
          writeAll(fd, tarHeader({ ...owned, kind: 'symlink', target: readlinkSync(path) }, geo.SOURCE_DATE_EPOCH));
        } else if (info.isDirectory()) {
          writeAll(fd, tarHeader({ ...owned, kind: 'directory' }, geo.SOURCE_DATE_EPOCH));
        } else if (info.isFile()) {
          const data = readFileSync(path);
          writeAll(fd, tarHeader({ ...owned, kind: 'file', size: data.length }, geo.SOURCE_DATE_EPOCH));
          writeAll(fd, data);
          writeAll(fd, Buffer.alloc(-data.length & 511));
        } else {
          throw new Error(`Unsupported file type: ${name}`);
        }
        first.set(info.ino, known ?? name);
      }
      writeAll(fd, TAR_END);
    } finally {
      closeSync(fd);
    }
  }
}

export function isPersonalPath(path: string): boolean {
  const name = normRel(path);
  return PERSONAL_EXACT_PATHS.has(name)
    // User data, runtime state, keys.
    || ['data/', 'run/', 'root/.ssh', 'etc/ssh/ssh_host_'].some((start) => name.startsWith(start))
    || (name.includes('/logFiles/') && name.endsWith('.log'));
}

/**
 * Extracts into the staging tree and returns the personal paths skipped.
 *
 * keepOwner takes the uid and gid of the tar. OTA packages carry the vendor's
 * build account (1000:1000), so they are installed as root instead.
 */
export function extractTar(tar: Buffer, st: Staging, { prefix = '', skipPersonal = false, keepOwner = false } = {}): string[] {
  const skipped: string[] = [];
  const placed = (name: string): string => (prefix ? `${prefix}/${name}` : name);
  for (const member of readTar(tar)) {
    const inner = normRel(member.name);
    if (!inner) continue;
    if (skipPersonal && isPersonalPath(inner)) {
      skipped.push(inner);
      continue;
    }
    const rel = placed(inner);
    const target = st.target(rel);
    const { mode, kind } = member;
    const owner = keepOwner ? { uid: member.uid, gid: member.gid } : { uid: 0, gid: 0 };
    st.special.delete(rel);
    const old = lstat(target);
    if (kind === 'directory') {
      if (old?.isSymbolicLink()) unlinkSync(target); // its target may be outside
      mkdirSync(target, { recursive: true });
      chmodSync(target, mode | 0o700);
      st.meta.set(rel, { mode, ...owner });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    if (old) unlinkSync(target);
    if (kind === 'symlink') {
      symlinkSync(member.target, target);
      st.meta.set(rel, { mode: 0o777, ...owner });
    } else if (kind === 'link') {
      const from = normRel(member.target);
      if (skipPersonal && isPersonalPath(from)) {
        skipped.push(inner);
        continue;
      }
      // link() does not follow a symlink in Linux.
      linkSync(st.target(placed(from)), target);
      const meta = st.meta.get(placed(from));
      if (!meta) throw new Error(`${rel}: link to ${from}, which the archive has not`);
      st.meta.set(rel, meta);
    } else if (kind === 'file') {
      writeFileSync(target, tar.subarray(member.offset, member.offset + member.size));
      chmodSync(target, mode | 0o600);
      st.meta.set(rel, { mode, ...owner });
    } else if (kind === 'other') {
      throw new Error(`Unsupported tar member type: ${member.name}`);
    } else {
      st.special.set(rel, { ...member, ...owner });
    }
  }
  return skipped;
}

/**
 * Copies a rootfs directory or tar into staging without personal files.
 *
 * A directory has the owner of whoever unpacked it, so only a tar can set an
 * owner other than 0:0.
 */
function loadRootfs(rootfs: string, st: Staging): string[] {
  if (!statSync(rootfs).isDirectory()) return extractTar(readPacked(rootfs), st, { skipPersonal: true, keepOwner: true });
  const skipped: string[] = [];
  const copy = (from: string, to: string, prefix: string): void => {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from).sort(byText)) {
      const [source, target] = [join(from, name), join(to, name)];
      if (isPersonalPath(prefix + name)) {
        skipped.push(prefix + name);
        continue;
      }
      const info = lstatSync(source);
      if (info.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
      else if (info.isDirectory()) copy(source, target, `${prefix}${name}/`);
      else if (info.isFile()) {
        copyFileSync(source, target);
        chmodSync(target, info.mode & 0o7777);
      } else throw new Error(`Not a file, directory or link: ${source}`);
    }
    chmodSync(to, statSync(from).mode & 0o7777);
  };
  copy(rootfs, st.root, '');
  return skipped;
}

/** Reads the unit's personal values from the source, to prove none survive. */
function collectForbiddenNeedles(rootfs: string): Buffer[] {
  const wanted = ['opt/config/Adventurer5M.json', 'opt/config/Adventurer5MPro.json', 'opt/private.pem', 'opt/key.priv'];
  const found = new Map<string, Buffer>();
  if (statSync(rootfs).isDirectory()) {
    for (const rel of wanted) if (stat(join(rootfs, rel))?.isFile()) found.set(rel, readFileSync(join(rootfs, rel)));
  } else {
    const tar = readPacked(rootfs);
    for (const m of readTar(tar)) if (m.kind === 'file' && wanted.includes(normRel(m.name))) found.set(normRel(m.name), tar.subarray(m.offset, m.offset + m.size));
  }
  const needles = new Set<string>();
  for (const [rel, raw] of found) {
    if (!rel.endsWith('.json')) {
      // The first PEM lines are the same in every key; take the body.
      for (const line of raw.toString('latin1').split(/\r\n|\n|\r/).slice(4, 6)) if (line.length >= 32) needles.add(line);
      continue;
    }
    const { general } = JSON.parse(raw.toString('utf8')) as { general?: Record<string, unknown> };
    for (const key of ['printerSerialNumber', 'printerName', 'lanCode']) {
      const value = general?.[key];
      if (typeof value === 'string' && [...value].length >= 6 && ![NEUTRAL_SERIAL, NEUTRAL_NAME, NEUTRAL_LAN_CODE].includes(value)) needles.add(value);
    }
  }
  return [...needles].map((n) => Buffer.from(n));
}

// Not in the types of TypeScript yet: the text of a number, and a number as text.
interface NumberText { rawJSON(text: string): unknown; parse(text: string, reviver: (key: string, value: unknown, context: { source?: string }) => unknown): unknown }
const numberText = JSON as unknown as NumberText;

/** A number as Python's json writes it, as in every image so far: 1.0 stays 1.0. */
function numberAsBefore(source: string): string {
  if (!/[.eE]/.test(source)) return source;
  const value = Number(source);
  const [digits, exponent] = value.toExponential().split('e') as [string, string];
  const power = Number(exponent);
  if (value !== 0 && (power < -4 || power >= 16)) return `${digits}e${power < 0 ? '-' : '+'}${String(Math.abs(power)).padStart(2, '0')}`;
  const plain = Object.is(value, -0) ? '-0' : power < 0 && value !== 0 ? value.toFixed(Math.max(0, digits.replace(/[-.]/g, '').length - 1 - power)) : String(value);
  return plain.includes('.') ? plain : `${plain}.0`;
}

type Settings = Record<string, unknown>;
const isSettings = (v: unknown): v is Settings => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Gives Adventurer5M.json or Adventurer5MPro.json a neutral identity, in place. */
export function patchPrinterConfig(path: string): void {
  const data = numberText.parse(readFileSync(path, 'utf8'), (_, value, { source }) => (typeof value === 'number' ? numberText.rawJSON(numberAsBefore(source!)) : value));
  if (!isSettings(data)) throw new Error(`${path}: not an object`);
  const change = (section: string, values: Settings): void => {
    const old = data[section] ?? {};
    if (!isSettings(old)) throw new Error(`${path}: ${section} is not an object`);
    data[section] = { ...old, ...values };
  };
  change('general', {
    printerSerialNumber: NEUTRAL_SERIAL, printerName: NEUTRAL_NAME, printerLanguage: NEUTRAL_LANGUAGE, lanCode: NEUTRAL_LAN_CODE,
    guide: false, firstBuild: false,
  });
  change('flashcloud', { flashCloudStatus: false, flashCloudAccount: '', flashCloudRegCode: '' });
  change('polarcloud', { polarCloudStatus: false, polarCloudAccount: '', polarCloudPINCode: '', polarCloudSerialNo: '' });
  change('network', { wifiStationStatus: false, wifiHotspotStatus: false });
  change('webConsole', { isFirstLogin: true });
  const isRaw = (JSON as unknown as { isRawJSON(v: unknown): boolean }).isRawJSON;
  const sorted = JSON.stringify(data, (_, v: unknown) => (isSettings(v) && !isRaw(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => byText(a, b))) : v), 2);
  writeFileSync(path, `${sorted.replace(/[\x7f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}\n`);
}

/** Creates the runtime mount points and fails if any mount point is missing. */
export function ensureMountPoints(st: Staging): void {
  for (const [rel, mode] of RUNTIME_DIRS) {
    const path = st.target(rel);
    if (lstat(path)) continue;
    mkdirSync(path);
    st.meta.set(rel, { mode, uid: 0, gid: 0 });
  }
  const wanted = new Set<string>(REQUIRED_DIRS);
  const fstab = st.source('etc/fstab');
  for (const line of fstab ? readFileSync(fstab, 'utf8').split('\n') : []) {
    const [, mount] = line.split('#')[0]!.trim().split(/\s+/);
    if (mount?.startsWith('/') && normRel(mount)) wanted.add(normRel(mount));
  }
  const missing = [...wanted].sort(byText).filter((rel) => !lstat(join(st.root, rel))?.isDirectory());
  if (missing.length) throw new Error(`Rootfs lacks mount points: ${missing.map((rel) => `/${rel}`).join(', ')}`);
}

const WPA_EMPTY = 'ctrl_interface=/var/run/wpa_supplicant\nupdate_config=1\n';

/** Files this tool writes. make-recipe accepts them only with these exact bytes. */
export const GENERATED_FILES: ReadonlyMap<string, Buffer> = new Map([
  ['etc/MAC', Buffer.from(`${NEUTRAL_MAC_ADDR}\n`)],
  ['etc/hostname', Buffer.from('ad5m-twin\n')],
  ['etc/wpa_supplicant.conf', Buffer.from(WPA_EMPTY)],
  ['etc/wifi/wpa_supplicant.conf', Buffer.from(WPA_EMPTY)],
]);

/** Writes neutral identity files and removes Wi-Fi credentials and unit keys. */
export function applyNeutralIdentity(st: Staging): void {
  for (const [rel, data] of GENERATED_FILES) {
    if (rel.startsWith('etc/wifi/') && !stat(st.target('etc/wifi'))?.isDirectory()) continue;
    st.install(data, rel, 0o644);
  }
  for (const rel of ['opt/private.pem', 'opt/key.priv', 'opt/key.pub', 'opt/config/twin_identity.json']) {
    const path = st.target(rel);
    if (lstat(path)) unlinkSync(path);
    st.meta.delete(rel);
  }
  for (const name of ['Adventurer5M.json', 'Adventurer5MPro.json']) {
    const config = st.source(`opt/config/${name}`);
    if (config) patchPrinterConfig(config);
  }
}

export interface ToolResult { status: number | null; error: string }
export type Tool = (command: string[], env?: Record<string, string>) => ToolResult;

const tool: Tool = (command, env = {}) => {
  const done = Bun.spawnSync(command, { env: { ...process.env, ...env }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: TOOL_LIMIT_MS });
  return { status: done.exitCode, error: done.stderr.toString() };
};

function mustDo(command: string[], env?: Record<string, string>): void {
  const { status, error } = tool(command, env);
  if (status !== 0) throw new Error(`${command[0]} ended with ${status}: ${error}`);
}

/** Generates /opt/private.pem, key.pub and key.priv as create_key() does. The keys are random, so the image is no longer reproducible. */
function generateBuildKeypair(rootfsDir: string): void {
  if (!Bun.which('openssl')) throw new Error('--generate-key needs openssl');
  const opt = join(rootfsDir, 'opt');
  mkdirSync(opt, { recursive: true });
  const pair = join(opt, 'private.pem');
  if (existsSync(pair)) return;
  mustDo(['openssl', 'genrsa', '-des3', '-passout', 'pass:abcd', '-out', pair, '2048']);
  const from = ['openssl', 'rsa', '-in', pair, '-passin', 'pass:abcd', '-outform', 'PEM'];
  mustDo([...from, '-pubout', '-out', join(opt, 'key.pub')]);
  mustDo([...from, '-out', join(opt, 'key.priv')]);
}

type Copy = readonly [name: string, tree: Staging, rel: string];

/** Applies an official OTA package as flashforge_init.sh and run.sh do. Returns the version of each component. */
export function applyOta(otaPath: string, st: Staging, p1: string, udisk: Staging): Record<string, string> {
  const versions: Record<string, string> = {};
  const ota = readFileSync(otaPath);
  const members = new Map(readTar(ota).map((m) => [normRel(m.name), m]));
  const read = (name: string): Buffer => {
    const m = members.get(name)!;
    if (m.kind !== 'file') throw new Error(`OTA member is not a file: ${name}`);
    return ota.subarray(m.offset, m.offset + m.size);
  };

  const plain: Copy[] = [
    ['shadow', st, 'etc/shadow'],
    ['inittab', st, 'etc/inittab'],
    ['boot.img', st, 'opt/boot.img'],
    ['mencoder', st, 'opt/mencoder'],
    ['Cube-PLA-Test.gx', st, 'root/Cube-PLA-Test.gx'],
    ['Cube-PLA-Test.gx', udisk, 'Cube-PLA-Test.gx'],
  ];
  for (const [name, tree, rel] of plain) if (members.has(name)) tree.install(read(name), rel, name === 'shadow' ? 0o600 : members.get(name)!.mode & 0o777);

  for (const prefix of ['control', 'kernel', 'software', 'library']) {
    const component = [...members.keys()].filter((n) => n.startsWith(`${prefix}-`) && n.endsWith('.tar.xz')).sort(byText).at(-1);
    if (component === undefined) continue;
    const version = component.slice(prefix.length + 1, -'.tar.xz'.length);
    versions[prefix] = version;

    // Delete old component versions as flashforge_init.sh does.
    st.dropTree(`opt/PROGRAM/${prefix}`);
    if (component.includes('/')) throw new Error(`OTA member is not a component name: ${component}`);
    const at = `opt/PROGRAM/${prefix}/${version}`;
    const dir = st.target(at);
    mkdirSync(dirname(dir), { recursive: true });
    mkdirSync(dir);
    extractTar(read(component), st, { prefix: at });

    let copies: Copy[] = [];
    if (prefix === 'control') {
      // Omit Update flag so auto_run.sh does not flash MCUs on first boot.
      rmSync(join(dir, 'Update'), { force: true });
    } else if (prefix === 'kernel') {
      for (const name of ['uImage', 'sunxi.dtb', 'bootlogo.bmp', 'fastbootlogo.bmp']) {
        const file = st.source(`${at}/${name}`);
        if (file) copyFileSync(file, join(p1, name));
      }
      copies = [
        ['8821cu.ko', st, 'lib/modules/8821cu.ko'],
        ['rcS', st, 'etc/init.d/rcS'],
        ['udhcpd.conf', st, 'etc/udhcpd.conf'],
      ];
    } else if (prefix === 'software') {
      copies = [
        ['auto_run.sh', st, 'opt/auto_run.sh'],
        ['rcS', st, 'etc/init.d/rcS'],
        ['network/iwlist', st, 'sbin/iwlist'],
        ['zip', st, 'bin/zip'],
        ['ntpclient', st, 'opt/ntpclient'],
        ['network/wifi_reconnect', st, 'bin/wifi_reconnect'],
        ['firmwareExe', udisk, 'logFiles/firmwareExe'],
      ];
    } else {
      copies = [
        ['create-rsa.sh', st, 'bin/create-rsa.sh'],
        ['ffstartup.cfg', st, 'opt/PROGRAM/ffstartup.cfg'],
        // run.sh of 5.1.9 and 5.2.0 copies this only if there is an
        // ffstartup-mipsle, so a stock update never does. The factory copy has
        // the same bytes and mode 0755.
        ['ffstartup-arm', st, 'opt/PROGRAM/ffstartup-arm'],
      ];
      const nim = st.source(`${at}/nim.tar`);
      if (nim) extractTar(readFileSync(nim), st, { prefix: 'opt' });
    }
    for (const [name, tree, rel] of copies) {
      const source = st.source(`${at}/${name}`);
      // run.sh marks what it copies executable.
      if (source) tree.install(readFileSync(source), rel, (statSync(source).mode & 0o777) | 0o111);
    }
  }
  return versions;
}

// What mformat of mtools 4.0.48 writes; every version writes its own number.
const FAT_OEM_NAME = 'MTOO4048';

/** Gives the boot sector of a FAT32 image, and its copy, the same name with every version of mtools. */
export function setOemName(image: string): void {
  const fd = openSync(image, 'r+');
  try {
    for (const sector of [0, pread(fd, 50, 2).readUInt16LE(0)]) {
      const head = pread(fd, sector * 512, 11);
      if (head[0] !== 0xeb || head.toString('latin1', 3, 7) !== 'MTOO') throw new Error(`mformat: sector ${sector} is not its boot sector`);
      writeAll(fd, Buffer.from(FAT_OEM_NAME), sector * 512 + 3);
    }
  } finally {
    closeSync(fd);
  }
}

function buildFatP1(p1: string, image: string, size: number): void {
  writeFileSync(image, '');
  truncateSync(image, size);
  const env = { TZ: 'UTC', SOURCE_DATE_EPOCH: String(geo.SOURCE_DATE_EPOCH), MTOOLS_NO_VFAT: '0' };
  mustDo(['mformat', '-i', image, '-F', '-N', '12345678', '-v', 'BOOT-RES', '::'], env);
  setOemName(image);
  for (const name of readdirSync(p1).sort(byText)) {
    const file = join(p1, name);
    if (!statSync(file).isFile()) continue;
    utimesSync(file, geo.SOURCE_DATE_EPOCH, geo.SOURCE_DATE_EPOCH);
    mustDo(['mcopy', '-m', '-i', image, file, `::${name}`], env);
  }
}

/**
 * Creates a deterministic Linux 5.4-compatible ext4 image.
 *
 * mke2fs reads a tar (e2fsprogs 1.47.1 or later, with libarchive), because a
 * directory would give every file the uid of the build user.
 */
export function buildExt4(src: Staging, image: string, size: number, uuid: string, hashSeed: string, label: string, runTool: Tool = tool): void {
  const tar = image.replace(/\.[^./]*$/, '.tar');
  src.writeTar(tar);
  const time = String(geo.SOURCE_DATE_EPOCH);
  const { status, error } = runTool(
    [
      'mke2fs', '-t', 'ext4', '-b', '4096', '-O', '^orphan_file,^metadata_csum_seed',
      '-E', `root_owner=0:0,hash_seed=${hashSeed},lazy_itable_init=0,lazy_journal_init=0`,
      '-U', uuid, '-L', label, '-d', tar, '-F', image, String(Math.floor(size / 4096)),
    ],
    { SOURCE_DATE_EPOCH: time, E2FSPROGS_FAKE_TIME: time },
  );
  unlinkSync(tar);
  if (status !== 0) {
    // An older one takes the tar for a directory.
    const hint = error.includes('Not a directory') ? 'It has to be of e2fsprogs 1.47.1 or later: an older one cannot read a tar.\n' : '';
    throw new Error(`mke2fs failed for ${label}:\n${hint}${error}`);
  }
}

/** Fails if the image holds a forbidden value. Sparse holes are skipped. */
function scanImageForNeedles(image: string, needles: readonly Buffer[]): void {
  if (!needles.length) return;
  const overlap = Math.max(...needles.map((n) => n.length)) - 1;
  const fd = openSync(image, 'r');
  try {
    for (const [start, end] of dataRanges(fd, 0, statSync(image).size)) {
      for (let pos = start; pos < end; pos += COPY_CHUNK_SIZE) {
        const data = pread(fd, pos, Math.min(COPY_CHUNK_SIZE + overlap, end - pos));
        // Do not print the value: build logs get shared.
        if (needles.some((n) => data.includes(n))) throw new Error(`A personal value of the source unit is in ${basename(image)} near byte ${pos}`);
      }
    }
  } finally {
    closeSync(fd);
  }
}

/** Copies the data of a sparse image and leaves its holes as holes. */
function copySparse(from: string, to: number, offset: number, size: number): void {
  const fd = openSync(from, 'r');
  try {
    for (const [start, end] of dataRanges(fd, 0, Math.min(size, statSync(from).size))) {
      for (let pos = start; pos < end; pos += COPY_CHUNK_SIZE) {
        const chunk = pread(fd, pos, Math.min(COPY_CHUNK_SIZE, end - pos));
        if (chunk.some(Boolean)) writeAll(to, chunk, offset + pos);
      }
    }
  } finally {
    closeSync(fd);
  }
}

const sectorsOf = (bytes: number): number => Math.ceil(bytes / geo.SECTOR_SIZE);

// Sectors a boot area may write: the two environments, and what lies before p1
// without the partition table and its copy.
const LBA_LOGICAL_OFFSET = geo.LBA_LOGICAL_OFFSET;
const GPT_SECTORS = sectorsOf(geo.buildPrimaryGpt().length);
const BOOT_AREA_WINDOWS = [
  [GPT_SECTORS, LBA_LOGICAL_OFFSET],
  [LBA_LOGICAL_OFFSET + GPT_SECTORS, geo.RESERVED_SECTORS],
  ...geo.PARTITIONS.filter((p) => p.name === 'env' || p.name === 'env-redund').map((p) => [p.firstLba, p.lastLba + 1]),
] as [number, number][];

export interface BootPart { sector: number; data: Buffer; name: string }

/**
 * Every entry in layout.json of tools/bootchain, by sector.
 *
 * Throws if an entry has a wrong hash, overlaps another one, or leaves the
 * sectors a boot area may write.
 */
export function loadBootArea(area: string): BootPart[] {
  const layout = JSON.parse(readFileSync(join(area, 'layout.json'), 'utf8')) as unknown;
  if (!Array.isArray(layout) || !layout.length) throw new Error(`${area}: layout.json is not a list of entries`);
  const parts = layout.map((entry: unknown): BootPart => {
    if (!isSettings(entry)) throw new Error(`${area}: layout.json has an entry that is no object`);
    const { name, file, sha256: want, sector, file_offset: offset, size } = entry;
    if (typeof name !== 'string' || typeof file !== 'string' || typeof want !== 'string') throw new Error(`${area}: layout.json has an entry without name, file or sha256`);
    const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
    if (!count(sector) || !count(offset) || !count(size) || size === 0) throw new Error(`Boot area ${name}: bad sector, offset or size`);
    if (basename(file) !== file) throw new Error(`Boot area ${name}: ${file} is not a plain file name`);
    const data = readFileSync(join(area, file)).subarray(offset, offset + size);
    if (data.length !== size || sha256(data) !== want) throw new Error(`Boot area ${name}: SHA-256 differs from layout.json`);
    const end = sector + sectorsOf(size);
    if (!BOOT_AREA_WINDOWS.some(([lo, hi]) => lo <= sector && end <= hi)) {
      throw new Error(`Boot area ${name}: sectors ${sector} to ${end - 1} overlap a partition table or a partition other than p2 and p3`);
    }
    return { sector, data, name };
  }).sort((a, b) => a.sector - b.sector);
  parts.forEach((part, i) => {
    const before = parts[i - 1];
    if (before && before.sector + sectorsOf(before.data.length) > part.sector) throw new Error(`Boot area: two entries overlap at sector ${part.sector}`);
  });
  return parts;
}

export interface BuildOptions {
  rootfs: string;
  ota: string;
  out: string;
  otaSha256?: string;
  generateKey?: boolean;
  /** Output directory of tools/bootchain/build.sh. Its environments replace the generated ones. */
  bootArea?: string;
}

/** Assembles the complete sparse eMMC image. */
export function buildDisk({ rootfs, ota, out, otaSha256, generateKey = false, bootArea }: BuildOptions) {
  const bootParts = bootArea ? loadBootArea(bootArea) : [];
  const digest = sha256File(ota);
  if (otaSha256 && digest !== otaSha256) throw new Error(`OTA SHA-256 mismatch: got ${digest}, expected ${otaSha256}`);
  const needles = collectForbiddenNeedles(rootfs);

  mkdirSync(dirname(out), { recursive: true });
  const tmp = mkdtempSync(join(dirname(out), 'ad5m-build-'));
  let versions: Record<string, string>;
  let skipped: string[];
  try {
    const [rootfsDir, p1, udiskDir] = [join(tmp, 'rootfs'), join(tmp, 'p1'), join(tmp, 'udisk')];
    for (const dir of [rootfsDir, p1, udiskDir, ...['logFiles', 'config', 'update'].map((d) => join(udiskDir, d))]) mkdirSync(dir, { recursive: true });
    const st = new Staging(rootfsDir);
    const udisk = new Staging(udiskDir);
    skipped = loadRootfs(rootfs, st);
    versions = applyOta(ota, st, p1, udisk);
    applyNeutralIdentity(st);
    ensureMountPoints(st);
    if (generateKey) generateBuildKeypair(rootfsDir);

    const boot = { image: join(tmp, 'p1.fat'), ...geo.placeOf('boot-resource') };
    const root = { image: join(tmp, 'p6.ext4'), ...geo.placeOf('rootfs') };
    const user = { image: join(tmp, 'p7.ext4'), ...geo.placeOf('UDISK') };
    buildFatP1(p1, boot.image, boot.size);
    buildExt4(st, root.image, root.size, geo.ROOTFS_UUID, geo.ROOTFS_HASH_SEED, 'rootfs');
    buildExt4(udisk, user.image, user.size, geo.UDISK_UUID, geo.UDISK_HASH_SEED, 'UDISK');
    // Before anything is written to the output.
    for (const { image } of [boot, root, user]) scanImageForNeedles(image, needles);

    const made = `${out}.tmp`;
    rmSync(made, { force: true });
    const fd = openSync(made, 'wx', 0o644);
    try {
      ftruncateSync(fd, geo.DISK_TOTAL_SIZE);
      const gpt = geo.buildPrimaryGpt();
      writeAll(fd, gpt, 0);
      writeAll(fd, gpt, LBA_LOGICAL_OFFSET * geo.SECTOR_SIZE);
      for (const [name, flag] of [['env', 1], ['env-redund', 0]] as const) {
        const { offset, size } = geo.placeOf(name);
        const taken = bootParts.some(({ sector }) => sector * geo.SECTOR_SIZE >= offset && sector * geo.SECTOR_SIZE < offset + size);
        if (!taken) writeAll(fd, geo.buildUbootEnv(geo.DEFAULT_UBOOT_ENV, flag, size), offset);
      }
      for (const { image, offset, size } of [boot, root, user]) copySparse(image, fd, offset, size);
      writeAll(fd, geo.buildBackupGpt(), geo.LBA_BACKUP_GPT_ENTRIES * geo.SECTOR_SIZE);
      for (const { sector, data } of bootParts) writeAll(fd, data, sector * geo.SECTOR_SIZE);
    } finally {
      closeSync(fd);
    }
    renameSync(made, out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const { size, blocks } = statSync(out);
  return { out, size_bytes: size, allocated_bytes: blocks * 512, ota_sha256: digest, versions, skipped_personal_count: skipped.length };
}

const USAGE = `Usage: bun tools/image/build-disk.ts --rootfs PATH --ota FILE --out FILE [options]

  --rootfs PATH       rootfs tar (its owners are kept) or directory (all files become 0:0)
  --ota FILE          official Adventurer5MPro OTA .tgz
  --out FILE          output, a sparse raw disk image
  --ota-version V     version the OTA must be, checked by SHA-256: ${Object.keys(geo.KNOWN_OTA_SHA256).join(', ')} (default ${geo.DEFAULT_OTA_VERSION})
  --ota-sha256 HEX    expected SHA-256, for a version not listed
  --generate-key      put a random RSA key pair in /opt (local use; not reproducible, and a private key fails the leak scan)
  --boot-area DIR     output of tools/bootchain/build.sh: also write its boot0, TOC1 and environments`;

function main(args: string[]): number {
  const o = options(args, {
    rootfs: { type: 'string' }, ota: { type: 'string' }, out: { type: 'string' }, 'ota-version': { type: 'string', default: geo.DEFAULT_OTA_VERSION },
    'ota-sha256': { type: 'string' }, 'generate-key': { type: 'boolean' }, 'boot-area': { type: 'string' },
  }, ['rootfs', 'ota', 'out']);
  const otaSha256 = o['ota-sha256'] ?? geo.KNOWN_OTA_SHA256[o['ota-version']];
  if (!otaSha256) throw new UsageError(`--ota-version ${o['ota-version']}: not known`);
  const result = buildDisk({ rootfs: o.rootfs!, ota: o.ota!, out: o.out!, otaSha256, generateKey: o['generate-key'] ?? false, ...(o['boot-area'] ? { bootArea: o['boot-area'] } : {}) });
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

if (import.meta.main) await run(USAGE, main);
