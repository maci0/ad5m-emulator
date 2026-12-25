#!/usr/bin/env bun
// Acceptance checks on the composed root filesystem.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { run, UsageError } from '../image/args.ts';
import { byText } from '../image/fsmap.ts';
import { DEFAULT_UBOOT_ENV } from '../image/geometry.ts';
import { decompress, readTar } from '../image/tar.ts';
import { isZip, readZip } from '../image/zip.ts';
import { unpack } from './compose.ts';
import { walk } from './rules.ts';

const USAGE = `check.ts STEP... --out DIR --ota TGZ [--ota TGZ] [--dump DIR] [--src DIR]

steps:
  lay       unpack rootfs.tar and lay the OTA over it in DIR/laid
  libs      ld.so --list and symbol resolution of every dynamic program
  commands  every command named by the boot scripts exists
  paths     files named by the U-Boot environment, env.cfg and the strings of
            all OTA programs exist, if the factory system has them
  runs      core programs start under qemu-arm
  klippy    klippy reads its configuration and tries the serial ports
  hashes    list files identical to a vendor OTA or the factory dump
  blocks    list files that share 4 KiB blocks with vendor packages, for the
            allowlist of tools/verify (a report, never a failure)
  strings   no home directory of a build machine in any file

  --env FILE      U-Boot environment as text, in addition to the one of tools/image
  --scanner FILE  tools/verify/scan-artifact.ts
  --src DIR       directory with upstream archives or files (repeatable)

lay, libs, commands and paths run once per --ota; run the lay step before the
others. runs and klippy use the last one laid. The OTA and the dump are only
read. DIR/laid holds vendor files: it must stay in a scratch directory.`;

const QEMU = Bun.which('qemu-arm-static') ?? 'qemu-arm-static';
const NUMPY = 'opt/Python-3.7.11/lib/python3.7/site-packages/numpy';
const LD = '/lib/ld-linux.so.3';
/** LD_LIBRARY_PATH of env.cfg in the OTA's library package. */
const LIB_PATH = ['nim', 'libffi-3.4.4', 'cloud/curl-7.55.1-https', 'cloud/jsoncpp', 'cloud/boost', 'cloud/socketio', 'openssl-1.0.2d', 'ffmpeg-4.0.2', 'mjpg-streamer', 'x264', 'tslib-1.12', 'qt-4.8.6'].map((d) => `/opt/${d}/lib`).join(':');
const PY_PATH = '/opt/Python-3.7.11/lib:/opt/libffi-3.4.4/lib:/opt/openssl-1.0.2d/lib';
const PATHS = ['bin', 'sbin', 'usr/bin', 'usr/sbin', 'opt/cloud/curl-7.55.1-https/bin', 'opt/openssl-1.0.2d/bin', 'opt/tslib-1.12/bin', 'opt/ffmpeg-4.0.2/bin', 'opt/mjpg-streamer/bin'];
const SHELL_WORDS: ReadonlySet<string> = new Set('[ cd echo exit export set trap continue break test return read . unset shift wait local exec eval true false : source umask printf kill'.split(' '));
/** For a program of this computer. */
const TOOL_MS = 120_000;

interface Args {
  out: string;
  ota: string[];
  dump: string | undefined;
  env: string[];
  scanner: string | undefined;
  src: string[];
}
interface Listed { component: string; sha256: string | null }

const linesOf = (text: string): string[] => text.split(/\r\n|\r|\n/);
const wordsOf = (text: string): string[] => text.split(/\s+/).filter(Boolean);
const mark = (ok: boolean): string => (ok ? 'ok  ' : 'FAIL');
const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const isLink = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const noEntry = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) === undefined;
const listOf = (a: Args): Record<string, Listed> => JSON.parse(readFileSync(join(a.out, 'files.json'), 'utf8')) as Record<string, Listed>;
const last = (a: Args): string => {
  const ota = a.ota.at(-1);
  if (ota === undefined) throw new UsageError('needed: --ota');
  return ota;
};

/** The output of a program of this computer. */
function tool(command: string[], ok: readonly number[] = [0], stdin?: Buffer): { stdout: string; stderr: string } {
  const { exitCode, signalCode, stdout, stderr } = Bun.spawnSync(command, { ...(stdin && { stdin }), maxBuffer: 1e9, timeout: TOOL_MS, killSignal: 'SIGKILL' });
  if (exitCode === null || !ok.includes(exitCode)) throw new Error(`${command[0]} ended with ${signalCode ?? exitCode}: ${stderr}`);
  return { stdout: stdout.toString(), stderr: stderr.toString() };
}
/** Also what it says about a file that it does not understand. */
const readelf = (...args: string[]): string => tool(['readelf', ...args], [0, 1]).stdout;
const strings = (least: number, path: string): string => tool(['strings', '-n', String(least), path]).stdout;

interface Done { code: number; stdout: string; stderr: string; late: boolean }

/** Runs a target program under qemu-arm with the laid tree as root.
 *
 *  Group 5 is tty: openpty() wants its terminals in that group, as the devpts
 *  mount of S05devdirs sets it. */
async function target(laid: string, argv: readonly string[], env: Record<string, string> = {}, seconds = 30): Promise<Done> {
  const binds = ['--bind', laid, '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--ro-bind', QEMU, '/tmp/qemu'];
  const sets = Object.entries(env).flatMap(([k, v]) => ['-E', `${k}=${v}`]);
  const child = Bun.spawn(['bwrap', '--unshare-all', '--uid', '0', '--gid', '5', '--die-with-parent', '--clearenv', ...binds, '/tmp/qemu', ...sets, ...argv], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    child.kill('SIGKILL');
  }, seconds * 1000);
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  return { code, stdout, stderr, late };
}

/** As target(), for a program that has to end by itself. */
async function ends(...of: Parameters<typeof target>): Promise<Done> {
  const done = await target(...of);
  if (done.late) throw new Error(`${of[1].join(' ')} did not end`);
  return done;
}

interface Member { name: string; mode: number; data: Buffer }

/** The regular files of a tar, whatever its compression. */
function members(packed: Buffer): Member[] {
  const tar = decompress(packed);
  return readTar(tar).filter((m) => m.kind === 'file').map((m) => ({ name: m.name.replace(/^\.\//, ''), mode: m.mode, data: tar.subarray(m.offset, m.offset + m.size) }));
}

function put(root: string, rel: string, data: Buffer, mode: number): void {
  const path = join(root, rel);
  const inside = (): boolean => {
    let dir = dirname(path);
    while (!existsSync(dir)) dir = dirname(dir);
    return `${realpathSync(dir)}/`.startsWith(`${root}/`);
  };
  if (rel.split('/').includes('..') || !inside()) throw new Error(`${rel} leaves the tree`);
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  writeFileSync(path, data);
  chmodSync(path, mode | 0o600);
}

const laidDir = (a: Args, ota: string): string => join(a.out, 'laid', basename(ota, extname(ota)));

/** Destinations of the run.sh in each package. ffstartup-arm is meant to be
 *  copied, but run.sh tests for a wrong name. */
const INSTALLED: ReadonlyMap<string, string> = new Map([
  ['rcS', 'etc/init.d/rcS'],
  ['8821cu.ko', 'lib/modules/8821cu.ko'],
  ['udhcpd.conf', 'etc/udhcpd.conf'],
  ['auto_run.sh', 'opt/auto_run.sh'],
  ['network/iwlist', 'sbin/iwlist'],
  ['zip', 'bin/zip'],
  ['ntpclient', 'opt/ntpclient'],
  ['network/wifi_reconnect', 'bin/wifi_reconnect'],
  ['create-rsa.sh', 'bin/create-rsa.sh'],
  ['ffstartup.cfg', 'opt/PROGRAM/ffstartup.cfg'],
  ['ffstartup-arm', 'opt/PROGRAM/ffstartup-arm'],
]);

function lay(a: Args, ota: string): boolean {
  const dir = laidDir(a, ota);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const laid = realpathSync(dir);
  unpack(join(a.out, 'rootfs.tar'), laid);
  for (const { name, mode, data } of members(readFileSync(ota))) {
    if (name === 'inittab') put(laid, 'etc/inittab', data, mode);
    if (name === 'boot.img' || name === 'mencoder') put(laid, `opt/${name}`, data, mode);
    const [, part, rest] = /^(control|kernel|software|library)-(.*)\.tar\.xz$/.exec(name) ?? [];
    if (part === undefined) continue;
    for (const sub of members(data)) {
      put(laid, `opt/PROGRAM/${part}/${rest}/${sub.name}`, sub.data, sub.mode);
      const to = INSTALLED.get(sub.name);
      if (to !== undefined) put(laid, to, sub.data, sub.mode | 0o111);
      if (sub.name === 'nim.tar') for (const lib of members(sub.data)) put(laid, `opt/${lib.name}`, lib.data, lib.mode);
    }
  }
  // rcS makes these links.
  for (const name of ['ssl', 'crypto']) symlinkSync(`/usr/lib/lib${name}.so.1.1`, join(laid, `usr/lib/lib${name}.so.1.0.0`));
  console.log(`laid ${basename(ota)} over the tree`);
  return true;
}

/** ARM programs and libraries of the tree, with a slash in front. */
function elfFiles(root: string): { rel: string; fixed: boolean }[] {
  return walk(root).filter((rel) => lstatSync(join(root, rel)).isFile()).flatMap((rel) => {
    const head = readFileSync(join(root, rel)).subarray(0, 20);
    const arm = head.length === 20 && head.toString('latin1', 0, 4) === '\x7fELF' && head.readUInt16LE(18) === 40;
    return arm && (head[16] === 2 || head[16] === 3) ? [{ rel: `/${rel}`, fixed: head[16] === 2 }] : [];
  });
}

/** `work` on every item, four at a time, in the order of the items. */
async function pooled<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]!);
    }
  }));
  return out;
}

const PYTHON_HOSTS = ['/opt/Python-3.7.11/lib/libpython3.7m.so.1.0', '/opt/Python-3.7.11/bin/python3.7', '/lib/libpthread.so.0'];
/** Extension modules and plugins take symbols from the program that loads them
 *  and from its libraries, so those are looked up there. */
const LOADERS: readonly (readonly [part: string, hosts: readonly string[]])[] = [
  ['/Python-3.7.11/', PYTHON_HOSTS],
  ['/klippy/', PYTHON_HOSTS],
  ['/ts/', ['/opt/tslib-1.12/lib/libts.so.0']],
  ['/mjpg-streamer/', ['/opt/mjpg-streamer/mjpg_streamer', '/lib/libpthread.so.0']],
];

/** What ld.so says against a program, or null for one without NEEDED. */
async function complaints(laid: string, { rel, fixed }: { rel: string; fixed: boolean }): Promise<string[] | null> {
  if (!readelf('-dW', join(laid, rel)).includes('(NEEDED)')) return null;
  const env = { LD_LIBRARY_PATH: rel.includes('Python') ? PY_PATH : LIB_PATH };
  const trace = { ...env, LD_TRACE_LOADED_OBJECTS: '1' };
  // ld.so crashes under qemu-user when it loads a program with a fixed address
  // itself, the one of the factory image included. Such a program is started
  // with the variable that ldd uses.
  const listed = fixed ? await ends(laid, [rel], trace) : await ends(laid, [LD, '--list', rel], env);
  const bound = await ends(laid, fixed ? [rel] : [LD, rel], { ...trace, LD_WARN: '1', LD_BIND_NOW: '1' });
  const said = [listed.stdout, listed.stderr, bound.stdout, bound.stderr].flatMap(linesOf).filter((s) => /not found|undefined symbol|error|cannot/.test(s));
  const bad = [...new Set(said.map((s) => s.trim()))].sort(byText);
  if (listed.code || bound.code) bad.push(`exit ${listed.code}/${bound.code}`);
  return bad;
}

async function libs(a: Args, ota: string): Promise<boolean> {
  const laid = laidDir(a, ota);
  const ours = new Set(Object.keys(listOf(a)).map((p) => `/${p}`));
  const files = elfFiles(laid);
  const dynamic = (await pooled(files, async (f) => ({ rel: f.rel, bad: await complaints(laid, f) }))).filter((r): r is { rel: string; bad: string[] } => r.bad !== null);
  const vendor = dynamic.filter((r) => !ours.has(r.rel));
  let good = true;
  for (const { rel, bad } of dynamic) {
    if (!bad.length) continue;
    const hosts = LOADERS.find(([part]) => rel.includes(part))?.[1] ?? [];
    const names = bad.map((s) => /undefined symbol: (\w+)/.exec(s)?.[1]);
    const table = hosts.map((host) => follow(laid, host)).map((path) => (path === null ? '' : readelf('--dyn-syms', '-W', path))).join('');
    const defined = new Set(linesOf(table).map(wordsOf).filter((f) => f.length > 7 && f[6] !== 'UND').map((f) => f[7]!.split('@')[0]!));
    if (names.every((n) => n !== undefined && defined.has(n))) {
      console.log(`  ${rel}: ${names.length} symbols come from ${hosts.join(', ')}`);
      continue;
    }
    good = false;
    console.log(`FAIL ${rel}`);
    for (const s of bad.slice(0, 8)) console.log(`       ${s}`);
  }
  console.log(`${files.length} ARM files: ${dynamic.length} dynamic (${vendor.length} from the OTA), ${files.length - dynamic.length} static or without NEEDED`);
  for (const { rel, bad } of vendor) console.log(`  ${mark(!bad.length)} ${rel}`);
  return good;
}

/** The command names of a script, from ast-grep's bash parser. */
function scriptCommands(text: Buffer): Set<string> {
  const rule = '{id: c, language: bash, rule: {kind: command_name}}';
  const { stdout } = tool(['ast-grep', 'scan', '--json=compact', '--stdin', '--inline-rules', rule], [0], text);
  return new Set((JSON.parse(stdout || '[]') as { text: string }[]).map((m) => m.text.replace(/^["']+|["']+$/g, '')));
}

/** Follows links inside `root`. Null if the file does not exist. */
function follow(root: string, rel: string): string | null {
  let path = join(root, rel);
  for (let i = 0; i < 8; i++) {
    if (!isLink(path)) return existsSync(path) ? path : null;
    const link = readlinkSync(path);
    path = link.startsWith('/') ? join(root, link) : join(dirname(path), link);
  }
  return null;
}

/** Programs that the system calls by other means than a script. */
const TASK = ['busybox', 'udevd', 'fsck.ext4', 'fsck.vfat', 'mkfs.ext4', 'tinymix', 'wpa_supplicant', 'wpa_cli', 'hostapd', 'udhcpc', 'udhcpd', 'ffmpeg', 'mjpg_streamer', 'curl', 'openssl'];
/** Not part of the root filesystem at any time. */
const NEVER_HERE: ReadonlyMap<string, string> = new Map([
  ['/etc/preinit', 'absent in the factory image as well, BusyBox init logs it'],
  ['fsck.vfat', 'absent in the factory image as well'],
  ['./run.sh', "script of the OTA's control package, run in its directory"],
  ['/data/update/flashforge_init.sh', 'script of an update package'],
  ['/mnt/flashforge_init.sh', 'script of an update package'],
]);

const software = (laid: string, part: 'software' | 'library', name: string): string => {
  const [found] = [...new Bun.Glob(`opt/PROGRAM/${part}/*/${name}`).scanSync(laid)].sort(byText);
  if (found === undefined) throw new Error(`no ${name} in ${laid}/opt/PROGRAM/${part}`);
  return join(laid, found);
};

function commands(a: Args, ota: string): boolean {
  const laid = laidDir(a, ota);
  const named = new Map<string, Set<string>>();
  const add = (word: string, where: string): void => {
    if (!word || SHELL_WORDS.has(word) || /[$`]/.test(word)) return;
    if (!named.has(word)) named.set(word, new Set());
    named.get(word)!.add(where);
  };
  const files = ['etc/init.d/rcS', 'etc/init.d/rcK', 'opt/auto_run.sh', 'bin/wifi_reconnect', 'bin/create-rsa.sh', 'opt/klipper/start.sh', ...[...new Bun.Glob('opt/PROGRAM/*/*/run.sh').scanSync(laid)].sort(byText)];
  const scripts: Pick<Member, 'name' | 'data'>[] = files.map((f) => ({ name: basename(f), data: readFileSync(join(laid, f)) }));
  const init = members(readFileSync(ota)).find((m) => m.name === 'flashforge_init.sh');
  if (!init) throw new Error(`${basename(ota)} has no flashforge_init.sh`);
  scripts.push(init);
  const functions = new Set<string>();
  for (const { name, data } of scripts) {
    for (const [, fn] of data.toString().matchAll(/^\s*(?:function\s+)?(\w+)\s*\(\)/gm)) functions.add(fn!);
    for (const word of scriptCommands(data)) add(word, name);
  }
  for (const line of linesOf(readFileSync(join(laid, 'etc/inittab'), 'utf8'))) {
    if (line && !line.startsWith('#')) add(wordsOf(line.split(':').slice(3).join(':'))[0] ?? '', 'inittab');
  }
  for (const word of TASK) add(word, 'task');
  // Commands inside firmwareExe: strings that start with a program name of the
  // factory root filesystem.
  if (a.dump !== undefined) {
    const dump = a.dump;
    const known = new Set(['bin', 'sbin', 'usr/bin', 'usr/sbin'].flatMap((d) => readdirSync(join(dump, d))));
    for (const piece of linesOf(strings(4, software(laid, 'software', 'firmwareExe'))).flatMap((line) => line.split(/[;|&`]+|\$\(/))) {
      const words = wordsOf(piece);
      if (words.length > 1 && known.has(words[0]!.slice(words[0]!.lastIndexOf('/') + 1))) add(words[0]!, 'firmwareExe');
    }
  }
  const runs = (rel: string): boolean => {
    const path = follow(laid, rel);
    if (path === null || !isFile(path)) return false;
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const here = (word: string): boolean => (word.includes('/') ? [word] : PATHS.map((d) => `${d}/${word}`)).some(runs);
  const wanted = [...named].filter(([w]) => !functions.has(w)).sort(([x], [y]) => byText(x, y));
  const missing = wanted.filter(([w]) => !here(w));
  console.log(`${wanted.length} commands from ${scripts.length} scripts, inittab and firmwareExe`);
  console.log(`  ${wanted.filter((w) => !missing.includes(w)).map(([w]) => w).join(' ')}`);
  let good = true;
  for (const [word, where] of missing) {
    const factory = (): boolean => a.dump === undefined || word.includes('/') || PATHS.some((d) => !noEntry(join(a.dump!, d, word)));
    const note = NEVER_HERE.get(word) ?? (factory() ? '' : 'absent in the factory image as well');
    good &&= note !== '';
    console.log(`  ${note ? 'note' : 'MISSING'} ${word} (${[...where].sort(byText).join(', ')}) ${note}`);
  }
  return good;
}

/** Named by an OTA file, present in the factory system, not in this tree. */
const ABSENT: ReadonlyMap<string, string> = new Map([
  ['/etc/MAC', 'written by tools/image/build-disk.ts'],
  ['/etc/qtenv.sh', 'only in a comment of rcS'],
  ['/lib/firmware', 'the Wi-Fi module looks here for an optional file'],
  ['/opt/cloud/jsoncpp/lib', 'in LD_LIBRARY_PATH, but no program needs a library from it'],
  ['/opt/mjpg-streamer/lib', 'in LD_LIBRARY_PATH; the plugins are one directory up, in the run path'],
  ['/opt/config/Adventurer5M.json', 'state of one printer'],
  ['/opt/config/PowerOff', 'state of one printer'],
  ['/opt/config/printer.base.cfg', 'restored by firmwareExe'],
  ['/opt/config/printer.cfg', 'restored by firmwareExe'],
  ['/opt/key.priv', 'key of one printer, made by create-rsa.sh'],
  ['/opt/key.pub', 'key of one printer, made by create-rsa.sh'],
  ['/root/N32', 'written by IAPCommand after flashing, read by nothing'],
  ['/usr/sbin/myBin', 'firmwareExe renames telnetd to this'],
  ['/var/run/wpa_supplicant', 'made at run time'],
]);

function paths(a: Args, ota: string): boolean {
  const laid = laidDir(a, ota);
  const wanted = new Map<string, string>();
  const want = (path: string, where: string): void => {
    if (!wanted.has(path)) wanted.set(path, where);
  };
  // Boot arguments: what the kernel starts comes from the environment.
  const environments: [string, string][] = [['image environment', DEFAULT_UBOOT_ENV.join('\n')], ...a.env.map((f): [string, string] => [basename(f), readFileSync(f, 'utf8')])];
  for (const [where, text] of environments) for (const [, value] of text.matchAll(/^(?:rd)?init=(\S+)/gm)) wanted.set(value!, where);
  const boot = new Set(wanted.keys());
  // env.cfg uses %(NAME)s for its own values.
  const values = new Map<string, string>();
  for (const line of linesOf(readFileSync(software(laid, 'library', 'env.cfg'), 'utf8'))) {
    const at = line.indexOf('=');
    if (at >= 0 && !line.startsWith('#')) values.set(line.slice(0, at).trim(), line.slice(at + 1).trim().replace(/%\((\w+)\)s/g, (_, name: string) => values.get(name) ?? ''));
  }
  for (const [key, value] of values) for (const part of value.split(':')) if (part.startsWith('/') && !part.includes('%') && !part.startsWith('/dev/')) want(part, `env.cfg ${key}`);
  const strict = a.dump === undefined ? new Set(wanted.keys()) : boot;
  for (const base of ['opt/PROGRAM', 'etc/init.d/rcS', 'etc/inittab', 'opt/auto_run.sh']) {
    const top = join(laid, base);
    for (const file of isFile(top) ? [top] : walk(top).map((rel) => join(top, rel)).filter(isFile)) {
      for (const [path] of strings(5, file).matchAll(/(?<![\w.:/%$}])\/(?:bin|sbin|lib|etc|usr|opt|root|var)\/[\w.+/-]*[\w+]/g)) want(path, basename(file));
    }
  }
  let good = true;
  let present = 0;
  for (const [path, where] of [...wanted].sort(([x], [y]) => byText(x, y))) {
    if (follow(laid, path) !== null) {
      present++;
      continue;
    }
    if (!strict.has(path) && (a.dump === undefined || follow(a.dump, path) === null)) continue;
    const note = ABSENT.get(path) ?? '';
    good &&= note !== '';
    console.log(`  ${note ? 'note' : 'MISSING'} ${path} (${where}) ${note}`);
  }
  console.log(`${wanted.size} paths named, ${present} present`);
  return good;
}

/** Names what differs from the touch calls that firmwareExe relies on.
 *
 *  Config::updateFileModifyTime counts seconds past 59 and expects that they
 *  carry over. See patches/busybox. */
async function touchSeconds(laid: string): Promise<string[]> {
  const probe = join(laid, 'data/.touch-check');
  const minute = 1_577_840_460; // 2020-01-01 01:01:00 UTC
  const old = 1_600_000_000;
  const wrong: string[] = [];
  try {
    for (const [stamp, want] of [['202001010101.60', minute + 60], ['202001010101.61', minute + 61], ['202001010101.114', minute + 114], ['202013010101.05', null]] as const) {
      writeFileSync(probe, 'x');
      utimesSync(probe, old, old);
      const done = await ends(laid, ['/bin/busybox', 'touch', '-a', '-m', '-c', '-d', stamp, '/data/.touch-check'], { TZ: 'UTC0' });
      const got = Math.floor(statSync(probe).mtimeMs / 1000);
      const right = want === null ? done.code !== 0 && done.stderr.includes('invalid date') && got === old : done.code === 0 && got === want;
      if (!right) wrong.push(`${stamp}: status ${done.code}, time ${got}`);
    }
  } finally {
    rmSync(probe, { force: true });
  }
  return wrong;
}

type Run = readonly [argv: readonly string[], want: RegExp];
const RUNS: readonly Run[] = [
  [['/bin/busybox', 'ls', '/etc/fstab'], /\/etc\/fstab/],
  [['/sbin/udevd', '--version'], /\d/],
  [['/sbin/fsck.ext4', '-V'], /e2fsck/],
  [['/usr/bin/tinymix', '--help'], /usage/i],
  [['/usr/sbin/wpa_supplicant', '-v'], /wpa_supplicant v/],
  [['/usr/sbin/wpa_cli', '-v'], /wpa_cli v/],
  [['/opt/ffmpeg-4.0.2/bin/ffmpeg', '-version'], /ffmpeg version 4.0.2/],
  [['/opt/mjpg-streamer/bin/mjpg_streamer', '--help'], /usage/i],
  // The camera command line of firmwareExe, up to the missing camera.
  [['/opt/mjpg-streamer/bin/mjpg_streamer', '-i', 'input_uvc.so -r 1280x720 -f 30', '-o', 'output_file.so -f /data/camera -d 3000 -s 2', '-o', 'output_http.so -w /opt/mjpg-streamer/www --port 8080'], /error opening V4L|cannot open|not open|No such file/i],
  [['/opt/cloud/curl-7.55.1-https/bin/curl', '--version'], /curl 7.55.1.*OpenSSL\/1.0.2d/],
  [['/opt/openssl-1.0.2d/bin/openssl', 'version'], /OpenSSL 1.0.2d/],
  [['/opt/Python-3.7.11/bin/python3.7', '-c', "import ssl,zlib,ctypes,json,numpy,greenlet,cffi,jinja2,serial;print('py',numpy.fft.rfft(numpy.ones(4))[0].real)"], /py 4.0/],
];
/** What Forge-X needs of the system, without the library path of firmwareExe. */
const ADD_ON_RUNS: readonly Run[] = [
  [['/bin/bash', '-c', "a=(1 2 3); [[ x25 =~ ([0-9]+) ]] && printf 'bash %s %s %s' ${#a[@]} ${BASH_REMATCH[1]} ${BASH_VERSION}"], /bash 3 25 5.2.37/],
  [['/usr/bin/python3', '-c', "import json,os,sys;print(sys.prefix,os.confstr('CS_GNU_LIBC_VERSION'))"], /^\/opt\/Python-3.7.11 glibc 2.25$/m],
  [['/usr/bin/python', '-c', 'import sys;print(sys.version_info[:2])'], /\(3, 7\)/],
];

async function runs(a: Args): Promise<boolean> {
  const laid = laidDir(a, last(a));
  const wrong = await touchSeconds(laid);
  let good = !wrong.length;
  console.log(`  ${mark(good)} touch -d: ${wrong.join('; ') || 'as stock'}`);
  // The boot script of Forge-X waits for this one.
  const start = readFileSync(join(laid, 'opt/klipper/start.sh'), 'utf8').trimEnd();
  const returns = start.endsWith('&') && !/^\s*exec\b/m.test(start);
  good &&= returns;
  console.log(`  ${mark(returns)} opt/klipper/start.sh returns`);
  if (!statSync(join(laid, 'usr/lib/python3.7/site-packages'), { throwIfNoEntry: false })?.isDirectory()) {
    good = false;
    console.log('  FAIL /usr/lib/python3.7/site-packages is missing');
  }
  const all = [...RUNS.map((r) => [r, { LD_LIBRARY_PATH: r[0][0]!.includes('python') ? PY_PATH : LIB_PATH }] as const), ...ADD_ON_RUNS.map((r) => [r, {}] as const)];
  for (const [[argv, want], env] of all) {
    const done = await ends(laid, argv, env);
    const text = done.stdout + done.stderr;
    const ok = want.test(text) && !text.includes('error while loading');
    good &&= ok;
    const line = linesOf(text).find((s) => want.test(s)) ?? text.trim().slice(-300);
    console.log(`  ${mark(ok)} ${argv.join(' ').slice(0, 70)}: ${line.slice(0, 110)}`);
  }
  return good;
}

/** Enough of a machine to reach the serial ports; the pins are not real. */
const PRINTER_CFG = `[mcu]
serial: /dev/ttyS5
restart_method: command
[mcu eboard]
serial: /dev/ttyS1
restart_method: command
[virtual_sdcard]
path: /data
[pause_resume]
[display_status]
[input_shaper]
[printer]
kinematics: none
max_velocity: 600
max_accel: 20000
[gcode_macro T]
gcode: {% if 1 %} M117 a {% endif %}
`;

/** Names what is missing of patches/klipper, notices included. */
function klipperChanges(klippy: string): string[] {
  const toolhead = readFileSync(join(klippy, 'toolhead.py'), 'utf8');
  const tmc = readFileSync(join(klippy, 'extras/tmc.py'), 'utf8');
  const notice = '\n# Modified for ad5m-emulator on ';
  const wanted: [string, boolean][] = [
    ['toolhead.py: lookahead time', toolhead.includes('\nLOOKAHEAD_FLUSH_TIME = 0.5\n')],
    ['tmc.py: no driver checks', !tmc.includes('.start_checks(')],
    ['toolhead.py: notice', toolhead.includes(notice)],
    ['tmc.py: notice', tmc.includes(notice)],
  ];
  return wanted.filter(([, present]) => !present).map(([name]) => name);
}

async function klippy(a: Args): Promise<boolean> {
  const laid = laidDir(a, last(a));
  const missing = klipperChanges(join(laid, 'opt/klipper/klippy'));
  if (missing.length) {
    console.log(`  missing changes: ${missing.join(', ')}`);
    return false;
  }
  writeFileSync(join(laid, 'data/twin.cfg'), PRINTER_CFG);
  const log = join(laid, 'data/klippy.log');
  rmSync(log, { force: true });
  // klippy retries the serial port until it is stopped.
  await target(laid, ['/opt/Python-3.7.11/bin/python3.7', '/opt/klipper/klippy/klippy.py', '/data/twin.cfg', '-l', '/data/klippy.log', '-a', '/tmp/uds'], { LD_LIBRARY_PATH: PY_PATH }, 25);
  const text = existsSync(log) ? readFileSync(log, 'utf8') : '';
  for (const line of linesOf(text).filter((s) => /^Python|Git version|Unable to open|Starting serial|Traceback|Error/.test(s)).slice(0, 10)) console.log(`  ${line}`);
  return text.includes('Unable to open serial port') && !text.includes('Traceback');
}

/** Every file of an archive and of the archives inside it. */
function* nested(name: string, data: Buffer, depth = 0): Generator<[name: string, data: Buffer]> {
  yield [name, data];
  const packed = isZip(data) || (data[0] === 0x1f && data[1] === 0x8b) || /^(BZh|\xfd7zXZ)/.test(data.toString('latin1', 0, 5));
  if (depth > 4 || !(packed || data.toString('latin1', 257, 262) === 'ustar')) return;
  if (name.endsWith('.zip') && isZip(data)) {
    for (const f of readZip(data)) yield [`${name}!${f.name}`, f.data];
    return;
  }
  let inner: Member[];
  try {
    inner = members(data);
  } catch {
    return; // Not a tar, or only its beginning.
  }
  for (const m of inner) yield* nested(`${name}!${m.name}`, m.data, depth + 1);
}

/** Short files that the build writes, equal because the content is trivial. */
const GENERATED: ReadonlyMap<string, string> = new Map([
  ['etc/network/interfaces', 'the loopback lines of package/ifupdown-scripts/ifupdown-scripts.mk'],
  ['etc/timezone', 'the text Etc/UTC, from BR2_TARGET_LOCALTIME'],
  [`${NUMPY}-1.20.2-py3.7.egg-info/entry_points.txt`, "written by numpy's setup.py"],
  [`${NUMPY}-1.20.2-py3.7.egg-info/top_level.txt`, "written by numpy's setup.py"],
  [`${NUMPY}/core/lib/npy-pkg-config/mlib.ini`, "written by numpy's setup.py from mlib.ini.in"],
  [`${NUMPY}/core/lib/npy-pkg-config/npymath.ini`, "written by numpy's setup.py from npymath.ini.in"],
  [`${NUMPY}/random/_bounded_integers.pxd`, "written by numpy's setup.py from _bounded_integers.pxd.in"],
]);

/** The hashes in `wanted` that a file of the sources has, with its name. */
function findUpstream(wanted: Set<string>, sources: readonly string[]): Map<string, string> {
  const found = new Map<string, string>();
  const take = (data: Buffer, name: string): boolean => {
    const h = sha(data);
    if (!wanted.delete(h)) return false;
    found.set(h, name);
    return true;
  };
  for (const base of sources) {
    for (const rel of walk(base)) {
      if (!wanted.size) return found;
      const path = join(base, rel);
      if (path.split('/').some((p) => p === '.git' || p === 'output') || !lstatSync(path).isFile()) continue;
      const { size } = statSync(path);
      if (size < 300_000 && take(readFileSync(path), `${basename(base)}/${rel}!`)) continue;
      if (size < 60_000_000 && /\.(tar\.\w+|tgz|zip)$/.test(rel)) for (const [name, data] of nested(basename(rel), readFileSync(path))) take(data, name);
    }
  }
  return found;
}

function hashes(a: Args): boolean {
  const files = Object.entries(listOf(a)).filter((f): f is [string, { component: string; sha256: string }] => f[1].sha256 !== null);
  const vendor = new Map<string, string>();
  const note = (data: Buffer, name: string): void => {
    const h = sha(data);
    if (!vendor.has(h)) vendor.set(h, name);
  };
  const counts = a.ota.map((ota) => {
    let n = 0;
    for (const [name, data] of nested(basename(ota), readFileSync(ota))) {
      note(data, name);
      n++;
    }
    return `${basename(ota)}: ${n}`;
  });
  let n = 0;
  if (a.dump !== undefined) {
    for (const rel of walk(a.dump)) {
      const path = join(a.dump, rel);
      if (!lstatSync(path).isFile()) continue;
      try {
        note(readFileSync(path), `dump:/${rel}`);
        n++;
      } catch (e) {
        if (!(e instanceof Error && 'code' in e && e.code === 'EACCES')) throw e;
        console.log(`  unreadable: ${path}`);
      }
    }
  }
  counts.push(`dump: ${n}`);
  const same = files.filter(([, f]) => vendor.has(f.sha256)).sort(([x], [y]) => byText(x, y));
  // An identical file is fine when the pinned upstream source has it.
  const upstream = new Map([[sha(Buffer.alloc(0)), 'empty file']]);
  for (const [path, f] of same) {
    const why = GENERATED.get(path);
    if (why !== undefined) upstream.set(f.sha256, why);
  }
  for (const [h, name] of findUpstream(new Set(same.map(([, f]) => f.sha256).filter((h) => !upstream.has(h))), a.src)) upstream.set(h, name);
  console.log(`compared ${files.length} files with ${counts.join(', ')}`);
  console.log(`${same.length} identical files`);
  const bySource = new Map<string, number>();
  for (const [, f] of same) {
    const key = upstream.get(f.sha256)?.split('!')[0];
    if (key !== undefined) bySource.set(key, (bySource.get(key) ?? 0) + 1);
  }
  for (const [key, count] of [...bySource].sort(([x], [y]) => byText(x, y))) console.log(`  ${String(count).padStart(5)} also in upstream source ${key}`);
  const unexplained = same.filter(([, f]) => !upstream.has(f.sha256));
  for (const [path, f] of unexplained) console.log(`  NOT EXPLAINED ${path} (${f.component}) = ${vendor.get(f.sha256)}`);
  const report = Object.fromEntries(same.map(([path, f]) => [path, { upstream: upstream.get(f.sha256) ?? null, vendor: vendor.get(f.sha256) }]));
  writeFileSync(join(a.out, 'identical.json'), JSON.stringify(report, null, 1));
  return !unexplained.length;
}

function blocks(a: Args): boolean {
  if (a.scanner === undefined) throw new UsageError('blocks needs --scanner tools/verify/scan-artifact.ts');
  const [head, ...lines] = readFileSync(join(a.out, 'rootfs-manifest.tsv'), 'utf8').trimEnd().split('\n');
  const columns = head!.split('\t');
  const rows = new Map(lines.map((line) => {
    const cells = line.split('\t');
    return [cells[columns.indexOf('path')]!, (name: string): string => cells[columns.indexOf(name)]!] as const;
  }));
  // The scanner stops at a link without a target, such as /dev/fd.
  const scan = join(a.out, 'scan');
  rmSync(scan, { recursive: true, force: true });
  for (const [rel, f] of Object.entries(listOf(a))) {
    if (f.sha256 === null) continue;
    mkdirSync(dirname(join(scan, rel)), { recursive: true });
    linkSync(join(a.out, 'tree', rel), join(scan, rel));
  }
  const out: string[][] = [];
  for (const line of linesOf(tool([process.execPath, a.scanner, scan], [0, 1]).stderr).filter(Boolean)) {
    const [, kind, path, detail] = /^\[scan-artifact\] (?:FAIL|NOTICE) (\S+): (.+?) \((.*)\)$/.exec(line) ?? [];
    if (kind === undefined || path === undefined || detail === undefined) {
      console.log(`  not understood: ${line}`);
      continue;
    }
    const rel = relative(scan, path);
    const row = rows.get(rel);
    if (!row) throw new Error(`the scanner names ${rel}, which is not in the manifest`);
    out.push([rel, row('component'), row('version'), kind, detail, row('source')]);
  }
  const header = ['path', 'component', 'version', 'kind', 'detail', 'source'];
  writeFileSync(join(a.out, 'vendor-blocks.tsv'), [header, ...out].map((r) => `${r.join('\t')}\n`).join(''));
  // Formats that the scanner does not know are counted, not printed.
  const suffixes = new Map<string, number>();
  for (const row of [header, ...out]) {
    if (row[3] !== 'file-type') console.log(`  ${row.slice(0, 5).join(' | ')}`);
    else suffixes.set(extname(row[0]!) || 'none', (suffixes.get(extname(row[0]!) || 'none') ?? 0) + 1);
  }
  console.log(`  file type unknown to the scanner: ${[...suffixes].map(([s, n]) => `${s} ${n}`).join(', ') || 'none'}`);
  return true;
}

/** Example paths in the documentation of upstream sources. */
const HOME_EXAMPLES = /site-packages\/numpy\/lib\/(__pycache__\/)?(utils|_datasource)\./;

function homeStrings(a: Args): boolean {
  let bad = 0;
  const files = members(readFileSync(join(a.out, 'rootfs.tar')));
  for (const { name, data } of files) {
    for (const hit of [...new Set(data.toString('latin1').match(/\/home\/[\x20-\x7e]{0,60}/g))].sort(byText)) {
      const known = HOME_EXAMPLES.test(name);
      if (!known) bad++;
      console.log(`  ${known ? 'example' : 'FAIL'} ${name}: ${hit}`);
    }
  }
  console.log(`${files.length} files, ${bad} unexplained strings with /home/`);
  return bad === 0;
}

type Result = boolean | Promise<boolean>;
const PER_OTA: ReadonlyMap<string, (a: Args, ota: string) => Result> = new Map<string, (a: Args, ota: string) => Result>([['lay', lay], ['libs', libs], ['commands', commands], ['paths', paths]]);
const STEPS: ReadonlyMap<string, (a: Args) => Result> = new Map<string, (a: Args) => Result>([['runs', runs], ['klippy', klippy], ['hashes', hashes], ['blocks', blocks], ['strings', homeStrings]]);

function parse(args: string[]): { steps: string[]; a: Args } {
  let parsed;
  try {
    const one = { type: 'string' } as const;
    const many = { type: 'string', multiple: true, default: [] as string[] } as const;
    parsed = parseArgs({ args, allowPositionals: true, options: { out: one, ota: many, dump: one, env: many, scanner: one, src: many } });
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  const { values: v, positionals: steps } = parsed;
  if (v.out === undefined || !steps.length) throw new UsageError('needed: STEP and --out');
  const wrong = steps.find((s) => !PER_OTA.has(s) && !STEPS.has(s));
  if (wrong !== undefined) throw new UsageError(`no step ${wrong}`);
  return { steps, a: { out: resolve(v.out), ota: v.ota, dump: v.dump, env: v.env, scanner: v.scanner, src: v.src } };
}

async function main(args: string[]): Promise<number> {
  const { steps, a } = parse(args);
  let failed = false;
  for (const step of steps) {
    const [each, once] = [PER_OTA.get(step), STEPS.get(step)];
    const all: [string, () => Result][] = each ? a.ota.map((ota) => [`${step} ${basename(ota)}`, () => each(a, ota)]) : [[step, () => once!(a)]];
    for (const [name, work] of all) {
      console.log(`== ${name}`);
      const ok = await work();
      console.log(`== ${name} ${ok ? 'passed' : 'FAILED'}`);
      failed ||= !ok;
    }
  }
  return failed ? 1 : 0;
}

if (import.meta.main) await run(USAGE, main);
