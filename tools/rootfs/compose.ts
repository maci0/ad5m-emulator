#!/usr/bin/env bun
// Composes the publishable root filesystem from the staged builds.
//
// Reads the Buildroot tar, the /opt stages, the open font and overlay/, drops
// development files, strips ELF files, compiles the Python library and writes a
// sorted tar with root ownership and fixed times. Every file must match exactly
// one component in manifest.tsv, or the build fails.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { options, run } from '../image/args.ts';
import { byText } from '../image/fsmap.ts';
import { makeTar, type NewMember, readPacked, readTar } from '../image/tar.ts';
import { isZip, readZip } from '../image/zip.ts';
import { withTemperatureSigns } from './font.ts';
import { type Component, Rules, walk } from './rules.ts';

const USAGE = `compose.ts --work WORKDIR --out DIR [--list-only]
    --list-only composes the tree and prints its files, without the manifest check`;
const HERE = import.meta.dir;
const EPOCH = 1_700_000_000;
const PYTHON = 'opt/Python-3.7.11';

/** Directories that stay empty and are easy to lose: mount points of the stock
 *  fstab, inittab and auto_run.sh, and targets that OTA scripts copy into. */
const DIRS: ReadonlyMap<string, number> = new Map([
  ['proc', 0o755],
  ['sys', 0o755],
  ['dev', 0o755],
  ['tmp', 0o1777],
  ['run', 0o755],
  ['data', 0o755],
  ['mnt', 0o755],
  ['media', 0o755],
  ['root', 0o700],
  ['lib/modules', 0o755],
  ['opt/PROGRAM', 0o755],
  ['opt/config', 0o755],
  // Add-ons put Python modules here.
  ['usr/lib/python3.7/site-packages', 0o755],
]);
const VAR_LINKS = { cache: '../tmp', lock: '../tmp', log: '../tmp', spool: '../tmp', run: '../run' } as const;
/** The kernel opens /dev/console before inittab mounts devtmpfs. */
const NODES: ReadonlyMap<string, { major: number; minor: number; mode: number }> = new Map([
  ['dev/console', { major: 5, minor: 1, mode: 0o600 }],
  ['dev/null', { major: 1, minor: 3, mode: 0o666 }],
]);
const SUID = 'bin/busybox';
const GCC_LIBS = /^(lib|usr\/lib)\/lib(stdc\+\+|gcc_s|atomic|gfortran|gomp|quadmath|ssp|itm|asan|ubsan)[^/]*$/;

/** Development and documentation files that no program on the target reads. */
const DROP = new RegExp(
  [
    /(^|\/)(include|man|doc|info|pkgconfig|aclocal|cmake|mkspecs|examples|__pycache__)(\/|$)/,
    /\.(a|la|prl|pyc|pyo|h|c\.orig)$/,
    /^opt\/openssl-1\.0\.2d\/(ssl\/(misc|man)|bin\/c_rehash)/,
    /^opt\/cloud\/curl-7\.55\.1-https\/bin\/curl-config$/,
    /^opt\/ffmpeg-4\.0\.2\/share/,
    /^opt\/mjpg-streamer\/www\//,
    /^opt\/qt-4\.8\.6\/(bin|imports|phrasebooks|translations)(\/|$)/,
    /^opt\/qt-4\.8\.6\/lib\/fonts\//,
    /^opt\/qt-4\.8\.6\/plugins\/(script|qmltooling|accessible)(\/|$)/,
    /^opt\/qt-4\.8\.6\/plugins\/imageformats\/libq(mng|tiff)\.so$/,
    /^opt\/libffi-3\.4\.4\/share/,
    /^opt\/Python-3\.7\.11\/(share|bin\/(?!python3))/,
    /^opt\/Python-3\.7\.11\/bin\/python3.*config$/,
    /^opt\/Python-3\.7\.11\/lib\/python3\.7\/(test|idlelib|tkinter|turtledemo|lib2to3|ensurepip|distutils\/tests|unittest\/test|ctypes\/test|sqlite3\/test|venv|pydoc_data|config-3\.7m[^/]*)(\/|$)/,
    /^opt\/Python-3\.7\.11\/lib\/python3\.7\/site-packages\/numpy\/(f2py|distutils|doc)\//,
    /^opt\/Python-3\.7\.11\/lib\/python3\.7\/site-packages\/numpy\/(.*\/)?tests\//,
    /^opt\/Python-3\.7\.11\/lib\/python3\.7\/(turtle|_sysconfigdata_m_linux_arm-linux-gnueabi)\.py$/,
    /^opt\/Python-3\.7\.11\/lib\/python3\.7\/distutils\/command\/wininst-.*\.exe$/,
    /^bin\/(compile_et|mk_cmds)$/,
    /^etc\/init\.d\/S50crond$/,
    /^etc\/hostapd\.conf$/,
    /^usr\/share\/(et|ss)(\/|$)/,
    /^THIS_IS_NOT_YOUR_ROOT_FILESYSTEM$/,
  ].map((r) => r.source).join('|'),
);
/** numpy imports numpy.f2py and numpy.distutils only on request; headers of the
 *  Klipper C helper are kept, since they are part of its source. */
const KEEP = /^opt\/klipper\/|^etc\/(?!init\.d\/S50crond|hostapd\.conf)|^usr\/share\/zoneinfo\//;
const dropped = (rel: string): boolean => DROP.test(rel) && !KEEP.test(rel);

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const isLink = (path: string): boolean => lstatSync(path).isSymbolicLink();
/** Follows links. */
const isDir = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
const folder = (path: string): string => {
  mkdirSync(path, { recursive: true });
  return path;
};
const list = (what: string, items: readonly string[]): string => `${what}:\n  ${items.join('\n  ')}`;

function tool(command: readonly string[], env?: Record<string, string>): void {
  const { success, exitCode, signalCode } = Bun.spawnSync([...command], { stdio: ['ignore', 'inherit', 'inherit'], ...(env && { env }) });
  if (!success) throw new Error(`${command[0]} ended with ${exitCode ?? signalCode}`);
}

/** Unpacks a tar without its device nodes. Returns their number.
 *  All files get the time that they have in rootfs.tar: Klipper compiles its C
 *  helper again if the source is newer. */
export function unpack(archive: string, tree: string): number {
  const tar = readFileSync(archive);
  let nodes = 0;
  for (const m of readTar(tar)) {
    const rel = m.name.replace(/^\.(\/|$)/, '');
    if (!rel) continue;
    if (rel.startsWith('/') || rel.split('/').includes('..')) throw new Error(`${archive}: ${m.name} leaves the tree`);
    const path = join(tree, rel);
    if (m.kind === 'char' || m.kind === 'block') nodes++;
    else if (m.kind === 'directory') chmodSync(folder(path), m.mode & 0o755);
    else if (m.kind === 'symlink') symlinkSync(m.target, path);
    else if (m.kind === 'link') copyFileSync(join(tree, m.target.replace(/^\.\//, '')), path);
    else if (m.kind === 'file') {
      writeFileSync(path, tar.subarray(m.offset, m.offset + m.size), { mode: m.mode & 0o755 });
      utimesSync(path, EPOCH, EPOCH);
    }
    else throw new Error(`${archive}: ${m.name} is of a type that is not known`);
  }
  return nodes;
}

/** Copies `source` over `tree`. A file never replaces one from another stage. */
function merge(source: string, tree: string): void {
  for (const rel of walk(source)) {
    const [from, to] = [join(source, rel), join(tree, rel)];
    const link = isLink(from);
    if (!link && isDir(from)) {
      folder(to);
      continue;
    }
    if (dropped(rel)) continue;
    folder(dirname(to));
    if (exists(to)) throw new Error(`two stages install ${rel}`);
    if (link) symlinkSync(readlinkSync(from), to);
    else copyFileSync(from, to);
  }
}

/** Removes dropped paths and directories that became empty. */
function prune(tree: string): void {
  for (const rel of walk(tree)) if (dropped(rel) && !isDir(join(tree, rel))) unlinkSync(join(tree, rel));
  for (const rel of walk(tree).reverse()) {
    const path = join(tree, rel);
    if (/^(opt|usr)\//.test(rel) && !isLink(path) && isDir(path) && !readdirSync(path).length) rmdirSync(path);
  }
}

/** Precompiles with source hashes, so the files do not depend on times.
 *
 *  checked-hash also keeps firmwareExe's replacement of virtual_sdcard.py
 *  working: the interpreter sees the new source and recompiles it. */
function compilePython(tree: string, python: string): void {
  // Not -I: it ignores PYTHONHASHSEED, which fixes the order of stored sets.
  for (const rel of [`${PYTHON}/lib/python3.7`, 'opt/klipper/klippy']) {
    tool([python, '-s', '-m', 'compileall', '-q', '--invalidation-mode', 'checked-hash', '-d', `/${rel}`, join(tree, rel)], { PYTHONHASHSEED: '0', PATH: '/usr/bin' });
  }
}

const loadComponents = (): Record<string, Component> => (JSON.parse(readFileSync(join(HERE, 'components.json'), 'utf8')) as { components: Record<string, Component> }).components;

interface Owner { component: string; version: string; licence: string; source: string }

/** The manifest row of each path. A path that no row covers is an error. */
function classify(paths: readonly string[]): Map<string, Owner> {
  const [head, ...lines] = readFileSync(join(HERE, 'manifest.tsv'), 'utf8').trimEnd().split('\n');
  if (head !== 'path\tcomponent\tversion\tlicence\tsource') throw new Error('manifest.tsv: other columns');
  const byName = new Map<string, Owner>();
  const rows = lines.map((line): [string, string] => {
    const [path, component, version, licence, source, ...more] = line.split('\t');
    if (!path || !component || !version || !licence || !source || more.length) throw new Error(`manifest.tsv: not five columns: ${line}`);
    byName.set(component, { component, version, licence, source });
    return [path, component];
  });
  const listed = new Set(Object.keys(loadComponents()));
  const differ = [...new Set([...byName.keys(), ...listed])].filter((n) => !byName.has(n) || !listed.has(n));
  if (differ.length) throw new Error(`manifest.tsv and components.json differ in ${differ.sort(byText).join(', ')}`);
  const rules = new Rules(rows);
  const owner = new Map<string, Owner>();
  const missing: string[] = [];
  for (const path of paths) {
    const component = rules.find(path);
    if (component === undefined) missing.push(path);
    else owner.set(path, byName.get(component)!);
  }
  if (missing.length) throw new Error(list(`${missing.length} files without a manifest entry`, missing.slice(0, 60)));
  if (rules.unused().length) throw new Error(list('manifest entries that match nothing', rules.unused()));
  return owner;
}

/** The files below the top directory of an archive whose whole path matches. */
function archiveTexts(archive: string, wanted: RegExp): Map<string, Buffer> {
  const data = readPacked(archive);
  const files = isZip(data) ? readZip(data) : readTar(data).filter((m) => m.kind === 'file').map((m) => ({ name: m.name.replace(/^\.\//, ''), data: data.subarray(m.offset, m.offset + m.size) }));
  return new Map(files.map((f): [string, Buffer] => [f.name.split('/').slice(1).join('/'), f.data]).filter(([rel]) => wanted.test(rel)));
}

/** Installs the licence texts that the components require with a copy. */
function installLicences(tree: string, work: string): void {
  for (const [name, entry] of Object.entries(loadComponents())) {
    let texts: Map<string, Buffer>;
    if (name === 'ad5m-emulator' || entry.licence_dir === 'buildroot') texts = new Map([['COPYING', readFileSync(join(work, 'vendor/buildroot/COPYING'))]]);
    else if (entry.licence_dir !== undefined) {
      const from = join(work, 'br-out/legal-info/licenses', entry.licence_dir);
      texts = new Map(walk(from).filter((p) => !isDir(join(from, p))).map((p) => [p, readFileSync(join(from, p))]));
    } else {
      if (!entry.source.file || !entry.licence_texts) throw new Error(`components.json: ${name} has no archive with licence texts`);
      texts = archiveTexts(join(work, 'src-dl', entry.source.file), new RegExp(`^(?:${entry.licence_texts})$`));
    }
    if (!texts.size) throw new Error(`no licence text found for ${name}`);
    const to = folder(join(tree, 'usr/share/licenses', name));
    for (const [rel, data] of texts) writeFileSync(join(to, rel.replaceAll('/', '_')), data, { mode: 0o644 });
  }
}

function tarOf(tree: string): Buffer {
  const members = [...walk(tree), ...NODES.keys()].sort(byText).map((name): NewMember & { data?: Buffer } => {
    const owner = { name, uid: 0, gid: 0 };
    const node = NODES.get(name);
    if (node) return { ...owner, kind: 'char', ...node };
    const path = join(tree, name);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return { ...owner, kind: 'symlink', target: readlinkSync(path), mode: 0o777 };
    if (st.isDirectory()) return { ...owner, kind: 'directory', mode: DIRS.get(name) ?? 0o755 };
    const mode = name === 'etc/shadow' ? 0o600 : (st.mode & 0o100 ? 0o755 : 0o644) | (name === SUID ? 0o4000 : 0);
    return { ...owner, kind: 'file', mode, data: readFileSync(path) };
  });
  const tar = makeTar(members, EPOCH);
  // Filled up to a record of 20 blocks, as tar programs do.
  return Buffer.concat([tar, Buffer.alloc(Math.ceil(tar.length / 10_240) * 10_240 - tar.length)]);
}

/** Checks the tar, since empty directories get lost before it. */
function checkTar(tar: Buffer): void {
  const members = new Map(readTar(tar).map((m) => [m.name, m]));
  for (const [rel, mode] of DIRS) {
    const m = members.get(rel);
    if (m?.kind !== 'directory' || m.mode !== mode) throw new Error(`directory /${rel} with mode ${mode.toString(8)} is not in the tar`);
  }
  for (const [name, target] of Object.entries(VAR_LINKS)) {
    const m = members.get(`var/${name}`);
    if (m?.kind !== 'symlink' || m.target !== target) throw new Error(`/var/${name} is not a link to ${target}`);
  }
  const fstab = members.get('etc/fstab');
  if (!fstab) throw new Error('etc/fstab is not in the tar');
  for (const line of tar.toString('utf8', fstab.offset, fstab.offset + fstab.size).split('\n')) {
    const point = line.startsWith('#') ? undefined : line.trim().split(/\s+/)[1];
    if (point !== undefined && point !== '/' && members.get(point.replace(/^\/+/, ''))?.kind !== 'directory') throw new Error(`fstab mount point ${point} is not in the tar`);
  }
}

const isElf = (data: Buffer): boolean => data.toString('latin1', 0, 4) === '\x7fELF';
const programs = (tree: string): string[] =>
  walk(tree).filter((rel) => {
    const path = join(tree, rel);
    return lstatSync(path).isFile() && isElf(readFileSync(path));
  });

/** No home directory and no name of the build host may reach a program. */
function checkStrings(tree: string): void {
  const needles = ['/home/', hostname()].filter((n) => n.length > 3);
  for (const rel of programs(tree)) {
    const data = readFileSync(join(tree, rel));
    for (const needle of needles) {
      const at = data.indexOf(needle);
      if (at >= 0) throw new Error(`${rel} contains ${JSON.stringify(data.toString('latin1', at, at + 60))}`);
    }
  }
}

/** The runtime of GCC 4.9.4. The exact source of the GCC 5.3.1 release is
 *  offline; that of 4.9.4 is a tag in the GCC repository, and nothing needs a
 *  newer C++ runtime. */
function installGccRuntime(tree: string, lib: string): void {
  for (const rel of walk(tree)) if (GCC_LIBS.test(rel)) unlinkSync(join(tree, rel));
  for (const rel of ['lib/libgcc_s.so.1', 'usr/lib/libatomic.so.1']) writeFileSync(join(tree, rel), readFileSync(join(lib, basename(rel))), { mode: 0o644 });
  // An assert message holds the source path on Linaro's build server. The
  // directory becomes slashes, so that no offset changes.
  const cxx = readFileSync(join(lib, 'libstdc++.so.6.0.20')).toString('latin1');
  const clean = cxx.replace(/\/home\/[\x21-\x7e]+?(?=\/libstdc\+\+-v3\/)/g, (m) => '/'.repeat(m.length));
  writeFileSync(join(tree, 'usr/lib/libstdc++.so.6.0.20'), clean, { encoding: 'latin1', mode: 0o644 });
  symlinkSync('libstdc++.so.6.0.20', join(tree, 'usr/lib/libstdc++.so.6'));
}

/** Everything but the licence texts. */
function compose(tree: string, work: string): void {
  const nodes = unpack(join(work, 'br-out/images/rootfs.tar'), tree);
  console.log(`compose: ${nodes} device nodes of the Buildroot tar replaced by ${NODES.size}`);
  // Our C library replaces that of the toolchain.
  const base = join(work, 'base-build/rootfs');
  const old = readdirSync(join(tree, 'lib')).filter((n) => n.endsWith('-2.21.so')).map((n) => `lib/${n}`);
  for (const path of [...old, ...walk(base)].map((rel) => join(tree, rel))) if (exists(path) && !lstatSync(path).isDirectory()) unlinkSync(path);
  for (const stage of [base, join(work, 'opt-build/rootfs'), join(work, 'py-build/rootfs')]) merge(stage, tree);

  prune(tree);
  const fonts = folder(join(tree, 'opt/qt-4.8.6/lib/fonts'));
  writeFileSync(join(fonts, 'wqy-microhei.ttf'), withTemperatureSigns(readFileSync(join(work, 'src-dl/x/wqy/wqy-microhei/wqy-microhei.ttc'))));
  // firmwareExe loads its only font by this name.
  symlinkSync('wqy-microhei.ttf', join(fonts, 'code2000.ttf'));

  // Files of ours that replace Buildroot defaults.
  for (const rel of walk(join(HERE, 'overlay'))) {
    const [from, to] = [join(HERE, 'overlay', rel), join(tree, rel)];
    if (isDir(from)) folder(to);
    else {
      rmSync(to, { force: true });
      copyFileSync(from, to);
    }
  }
  for (const rel of DIRS.keys()) folder(join(tree, rel));
  for (const [name, target] of Object.entries(VAR_LINKS)) {
    const link = join(tree, 'var', name);
    if (exists(link) && !isLink(link)) rmdirSync(link);
    else rmSync(link, { force: true });
    symlinkSync(target, link);
  }
  installGccRuntime(tree, join(work, 'build/toolchains/gcc-linaro-4.9.4-2017.01-x86_64_arm-linux-gnueabi/arm-linux-gnueabi/lib'));
  const links = {
    // The stock U-Boot environment passes init=/init.
    init: 'bin/busybox',
    // create-rsa.sh expects the configuration one directory up.
    'opt/openssl-1.0.2d/openssl.cnf': 'ssl/openssl.cnf',
    // The factory has a second libpython here, so python3.7 starts without
    // LD_LIBRARY_PATH.
    'usr/lib/libpython3.7m.so.1.0': `../../${PYTHON}/lib/libpython3.7m.so.1.0`,
    // As in the factory system. Add-ons call python3 and put modules here.
    'usr/bin/python3': `/${PYTHON}/bin/python3.7`,
    'usr/bin/python': 'python3',
  };
  for (const [rel, target] of Object.entries(links)) symlinkSync(target, join(tree, rel));

  // Buildroot writes `git describe` here, which depends on the clone depth.
  const release = join(tree, 'usr/lib/os-release');
  const text = readFileSync(release, 'utf8');
  const version = /^VERSION_ID=(.+)$/m.exec(text)?.[1];
  if (version === undefined) throw new Error('os-release has no VERSION_ID');
  writeFileSync(release, text.replace(/^VERSION=.*$/gm, () => `VERSION=${version}`));

  for (const rel of walk(tree)) {
    const st = lstatSync(join(tree, rel));
    if (st.isFile()) chmodSync(join(tree, rel), (st.mode & 0o7777) | 0o600);
  }
  // ld.so and libpthread keep symbols that debuggers need; the dynamic symbol
  // table is what programs use.
  const strip = join(work, 'vendor/toolchains/gcc-linaro-5.3.1-2016.05-x86_64_arm-linux-gnueabi/bin/arm-linux-gnueabi-strip');
  tool([strip, '--strip-unneeded', '-R', '.comment', '-R', '.note.gnu.build-id', ...programs(tree).map((rel) => join(tree, rel))]);
  compilePython(tree, join(work, 'py-build/host/bin/python3.7'));
  checkStrings(tree);
}

const ascii = (json: string): string => json.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

function main(args: string[]): number {
  const a = options(args, { work: { type: 'string' }, out: { type: 'string' }, 'list-only': { type: 'boolean' } }, ['work', 'out']);
  const [work, out] = [resolve(a.work!), resolve(a.out!)];
  const tree = join(out, 'tree');
  rmSync(tree, { recursive: true, force: true });
  folder(tree);
  compose(tree, work);
  const files = (): string[] => walk(tree).filter((p) => !lstatSync(join(tree, p)).isDirectory());
  if (a['list-only']) {
    console.log(files().join('\n'));
    return 0;
  }
  installLicences(tree, work);
  const paths = files();
  const owner = classify([...paths, ...NODES.keys()]);
  let size = 0;
  const listing = paths.map((path) => {
    const data = isLink(join(tree, path)) ? null : readFileSync(join(tree, path));
    size += data?.length ?? 0;
    return { path, ...owner.get(path)!, sha256: data && sha256(data) };
  });
  const tar = tarOf(tree);
  checkTar(tar);
  writeFileSync(join(out, 'rootfs.tar'), tar);
  writeFileSync(join(out, 'files.json'), `${ascii(JSON.stringify(Object.fromEntries(listing.map((f) => [f.path, { component: f.component, sha256: f.sha256 }])), null, 1))}\n`);
  // The same evidence per file, with hashes, for make-recipe.ts --manifest.
  const rows = listing.map((f) => [f.path, f.component, f.version, f.licence, f.source, f.sha256 ?? '']);
  writeFileSync(join(out, 'rootfs-manifest.tsv'), [['path', 'component', 'version', 'licence', 'source', 'sha256'], ...rows].map((r) => `${r.join('\t')}\n`).join(''));
  const licences = new Map<string, number>();
  for (const f of listing) licences.set(f.licence, (licences.get(f.licence) ?? 0) + 1);
  console.log(`files ${paths.length}, ${size} bytes, tar ${tar.length} bytes`);
  for (const [name, count] of [...licences].sort(([, x], [, y]) => y - x)) console.log(`  ${String(count).padStart(6)}  ${name}`);
  console.log(`sha256 ${sha256(tar)}`);
  return 0;
}

if (import.meta.main) await run(USAGE, main);
