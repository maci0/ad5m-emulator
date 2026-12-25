// The way of a base pack from a release into the site, with a local server in
// place of GitHub.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { machineIn, packDir, publishedFirmware, type PublishedPacks, publishedWasm, successorOf } from '../../web/src/disk/published.ts';
import { type Archives, type Build, checkPublicCommit, download, fetchPacks, MAX_SITE, machineDir, machineEnv, ownSource, parsePacks, readArchives, stagePacks } from './packs.ts';

let dir = '';
let server: ReturnType<typeof Bun.serve>;
let list: PublishedPacks;
let requests: string[] = [];
const at = (...p: string[]) => join(dir, ...p);

function writePack(name: string, change: object = {}, version = '5.2.0'): string {
  const chunks = ['one', 'two'].map((t) => gzipSync(`${name} ${t}`));
  let off = 0;
  const table = chunks.map((c) => {
    const row = { off, comp_len: c.length, comp_sha256: createHash('sha256').update(c).digest('hex') };
    off += c.length;
    return row;
  });
  mkdirSync(at(name));
  writeFileSync(at(name, 'base.pack'), Buffer.concat(chunks));
  writeFileSync(at(name, 'recipe.json'), JSON.stringify({ version: 2, local_only: false, ota: { sources: [{ url: `https://example.org/Adventurer5MPro-${version}.tgz` }] }, base: { pack_size: off, chunks: table }, ...change }));
  return at(name);
}

function git(repo: string, ...args: string[]): string {
  const run = Bun.spawnSync(['git', '-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'commit.gpgsign=false', ...args]);
  if (!run.success) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

/** Commits files on top of the last commit and returns the new id. */
function commit(repo: string, files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(at(repo, name)), { recursive: true });
    writeFileSync(at(repo, name), text);
  }
  git(at(repo), 'add', '-A');
  git(at(repo), 'commit', '-q', '--allow-empty', '-m', 'x');
  return git(at(repo), 'rev-parse', 'HEAD');
}
const publish = (id: string) => git(at('public'), 'update-ref', 'refs/remotes/origin/main', id);

const SOURCES = { 'qemu/a.c': 'a', 'scripts/b.sh': 'b', 'tools/bootchain/own/loader.c': 'l', 'tools/rootfs/build.sh': 'r', 'firmware/eboard_iap/a.c': 'f' };
let build: Build;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-packs-'));
  mkdirSync(at('src'));
  mkdirSync(at('site'));
  writeFileSync(at('src', 'busybox.tar.bz2'), 'source');
  for (const name of ['u-boot.zip', 'libslirp-1.tar.gz']) writeFileSync(at('src', name), name);
  for (const repo of ['local', 'public']) git(dir, 'init', '-q', repo);
  git(at('public'), 'remote', 'add', 'origin', 'https://github.com/maci0/ad5m-emulator.git');
  build = {
    archives, repo: at('local'), publicRepo: at('public'),
    built: commit('local', SOURCES),
    commit: commit('public', { ...SOURCES, 'README.md': 'a snapshot' }),
  };
  publish(build.commit);
  list = stagePacks('packs-1', at('release'), at('src'), [['5.2.0', writePack('a')], ['5.1.9', writePack('b', {}, '5.1.9')]], build);
  requests = [];
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname.slice(1).replace('packs-1/', 'release/');
      if (req.method === 'GET') requests.push(path);
      return existsSync(at(path)) ? new Response(readFileSync(at(path))) : new Response(null, { status: 404 });
    },
  });
});
afterEach(async () => {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const named = (...names: string[]) => new Map(names.map((name) => [name, hash(name)]));
const archives: Archives = { boot: named('u-boot.zip'), qemu: named('qemu-1.tar.xz', 'dtc-1.tar.gz'), pack: new Map([['busybox.tar.bz2', hash('source')]]), native: named('libslirp-1.tar.gz'), windows: new Map(), macos: new Map() };
const get = () => fetchPacks(list, at('site'), archives, `http://127.0.0.1:${server.port}/`);

describe('packs', () => {
  test('the staged files reach the address the page asks for', async () => {
    expect(readdirSync(at('release')).sort()).toEqual([
      ownSource(build.commit), 'base-5.1.9.pack', 'base-5.2.0.pack', 'busybox.tar.bz2', 'libslirp-1.tar.gz', 'published-packs.json',
      'recipe-5.1.9.json', 'recipe-5.2.0.json', 'u-boot.zip',
    ]);
    expect(parsePacks(readFileSync(at('release', 'published-packs.json'), 'utf8'))).toEqual(list);
    await get();
    const refs = publishedFirmware(list);
    expect(refs.map((r) => r.version)).toEqual(['5.2.0', '5.1.9']);
    for (const [i, from] of ['a', 'b'].entries()) {
      const recipe = at('site', refs[i]!.recipeUrl);
      expect(readFileSync(recipe)).toEqual(readFileSync(at(from, 'recipe.json')));
      expect(readFileSync(recipe.replace('recipe.json', 'base.pack'))).toEqual(readFileSync(at(from, 'base.pack')));
    }
  });

  test('a changed, short or missing file stops it and leaves no pack', async () => {
    for (const [name, message] of [
      ['base-5.1.9.pack', 'SHA-256 differs'], ['recipe-5.2.0.json', 'SHA-256 differs'], ['base-5.2.0.pack', 'bytes, expected'],
      ['base-5.2.0.pack', 'HTTP 404'], ['busybox.tar.bz2', 'HTTP 404'],
    ] as const) {
      const good = readFileSync(at('release', name));
      if (message === 'HTTP 404') rmSync(at('release', name));
      else writeFileSync(at('release', name), message === 'SHA-256 differs' ? Buffer.concat([good.subarray(1), good.subarray(0, 1)]) : good.subarray(1));
      mkdirSync(at('site', 'firmware'), { recursive: true });
      await expect(get()).rejects.toThrow(message);
      expect(existsSync(at('site', 'firmware'))).toBe(false);
      writeFileSync(at('release', name), good);
    }
  });

  test('no pack without the U-Boot archive and our own source', async () => {
    const own = ownSource(build.commit);
    const full = list;
    for (const name of ['u-boot.zip', own]) {
      list = { ...full, sources: full.sources.filter((s) => s.name !== name) };
      await expect(get()).rejects.toThrow(`${name} is missing`);
      expect(existsSync(at('site', 'firmware'))).toBe(false);
    }
    list = { ...full, commit: undefined };
    await expect(get()).rejects.toThrow('the commit of our own source is not named');
    const stage = (out: string) => () => stagePacks('packs-1', at(out), at('src'), [['5.2.0', at('a')]], build);
    writeFileSync(at('src', 'u-boot.zip'), 'other');
    expect(stage('r1')).toThrow(/u-boot\.zip has SHA-256 .*, the licence page names/);
    writeFileSync(at('src', 'u-boot.zip'), 'u-boot.zip');
    writeFileSync(at('src', 'published-packs.json'), 'another list');
    expect(stage('r3')).toThrow('EEXIST');
    rmSync(at('src', 'published-packs.json'));
    // The archives of the release before, without one that is new in the packs.
    rmSync(at('src', 'busybox.tar.bz2'));
    writeFileSync(at('src', 'other.tar.bz2'), 'source');
    expect(stage('r4')).toThrow('busybox.tar.bz2 is missing');
    rmSync(at('src', 'u-boot.zip'));
    expect(stage('r2')).toThrow('u-boot.zip is missing');
    expect(existsSync(at('r2', 'published-packs.json'))).toBe(false);
  });

  /** A release with a QEMU build, on the server, and a site that was built for it. */
  function releaseQemu(): string {
    for (const [name, text] of [['qemu-system-arm.wasm', 'wasm'], ['qemu-system-arm.js', 'js'], ['eboard_iap_64k.bin', 'boot']] as const) {
      mkdirSync(at('vm'), { recursive: true });
      writeFileSync(at('vm', name), text);
    }
    for (const name of archives.qemu.keys()) writeFileSync(at('src', name), name);
    build = { ...build, wasm: at('vm', 'qemu-system-arm.wasm'), built: commit('local', { 'wasm/build.sh': 'w' }), commit: commit('public', { 'wasm/build.sh': 'w' }) };
    publish(build.commit);
    rmSync(at('release'), { recursive: true });
    list = stagePacks('packs-1', at('release'), at('src'), [['5.2.0', at('a')]], build);
    const machine = machineDir(list.qemu!);
    mkdirSync(at('site', 'assets'), { recursive: true });
    writeFileSync(at('site', 'assets', 'index.js'), `const m="${machine}";`);
    return machine;
  }

  test('without a QEMU build the site gets no address and no file', async () => {
    const empty = { release: null, packs: [], sources: [] };
    expect(machineEnv(empty)).toBe('');
    expect(machineEnv(list)).toBe('');
    // No request either: nothing listens there.
    expect(await fetchPacks(empty, at('site'), archives, 'http://127.0.0.1:1/')).toEqual([]);
    expect(readdirSync(at('site'))).toEqual([]);
  });

  test('the QEMU build and the bootloader reach the directory the site was built for', async () => {
    const machine = releaseQemu();
    expect(machine).toMatch(/^machine-[0-9a-f]{12}\/$/);
    expect(machineEnv(list)).toBe(`VITE_MACHINE=${machine}\n`);
    // The page knows its emulator by this name, without loading it.
    expect(await publishedWasm(machine, list)).toBe(hash('wasm'));
    expect(await publishedWasm('machine-0123456789ab/', list)).toBeNull();
    expect(list.qemu).toEqual({ wasm: { size: 4, sha256: hash('wasm') }, js: { size: 2, sha256: hash('js') }, bootloader: { size: 4, sha256: hash('boot') } });
    // One of an earlier release goes away.
    mkdirSync(at('site', 'machine-0123456789ab'));
    writeFileSync(at('site', 'machine-0123456789ab', 'qemu-system-arm.wasm'), 'old');
    for (let run = 0; run < 2; run++) {
      expect(await get()).toEqual([packDir(list.packs[0]!), machine]);
      expect(readdirSync(at('site')).sort()).toEqual(['assets', 'firmware', machine.slice(0, -1)]);
      expect(readdirSync(at('site', machine)).sort()).toEqual(['eboard_iap_64k.bin', 'qemu-system-arm.js', 'qemu-system-arm.wasm']);
      for (const name of readdirSync(at('site', machine))) expect(readFileSync(at('site', machine, name))).toEqual(readFileSync(at('vm', name)));
    }
    // A change of any of the three gives another directory.
    const names = (['js', 'wasm', 'bootloader'] as const).map((part) => machineDir({ ...list.qemu!, [part]: { size: 1, sha256: hash('new') } }));
    expect(new Set([machine, ...names]).size).toBe(4);
  });

  test('a wrong part of the QEMU build stops it and leaves nothing', async () => {
    const machine = releaseQemu();
    for (const name of ['qemu-system-arm.js', 'qemu-system-arm.wasm', 'eboard_iap_64k.bin']) {
      const good = readFileSync(at('release', name));
      writeFileSync(at('release', name), Buffer.alloc(good.length, 'x'));
      await expect(get()).rejects.toThrow(`${name}: SHA-256 differs`);
      rmSync(at('release', name));
      await expect(get()).rejects.toThrow(`${name}: HTTP 404`);
      writeFileSync(at('release', name), good);
      expect(readdirSync(at('site'))).toEqual(['assets']);
    }
    writeFileSync(at('site', 'assets', 'index.js'), 'built for another one');
    await expect(get()).rejects.toThrow(`the site was built without VITE_MACHINE=${machine}`);
    writeFileSync(at('site', 'assets', 'index.js'), machine);
    writeFileSync(at('site', 'assets', 'qemu-system-arm.wasm'), 'wasm');
    await expect(get()).rejects.toThrow('not from the release: assets/qemu-system-arm.wasm');
    rmSync(at('site', 'assets', 'qemu-system-arm.wasm'));
    list.sources = list.sources.filter((s) => s.name !== 'dtc-1.tar.gz');
    await expect(get()).rejects.toThrow('dtc-1.tar.gz is missing');
    expect(readdirSync(at('site'))).toEqual(['assets']);
  });

  test('a QEMU build is staged only as a whole and with its source', () => {
    releaseQemu();
    const stage = (out: string) => () => stagePacks('packs-1', at(out), at('src'), [['5.2.0', at('a')]], build);
    writeFileSync(at('src', 'qemu-1.tar.xz'), 'other');
    rmSync(at('src', 'dtc-1.tar.gz'));
    expect(stage('r1')).toThrow(/qemu-1\.tar\.xz has SHA-256 .*; dtc-1\.tar\.gz is missing/);
    for (const name of archives.qemu.keys()) writeFileSync(at('src', name), name);
    writeFileSync(at('src', 'qemu-system-arm.js'), 'a source with the name of another file');
    expect(stage('r2')).toThrow('EEXIST');
    rmSync(at('src', 'qemu-system-arm.js'));
    rmSync(at('vm', 'eboard_iap_64k.bin'));
    expect(stage('r3')).toThrow('ENOENT');
    for (const out of ['r1', 'r2', 'r3']) expect(existsSync(at(out, 'published-packs.json'))).toBe(false);
  });

  test('our own source is a public commit with the source that was built', () => {
    const check = (change: Partial<Build>) => () => checkPublicCommit({ ...build, ...change }, 'packs-1');
    expect(check({})).not.toThrow();
    const listed = Bun.spawnSync(['tar', '-tzf', at('release', ownSource(build.commit))]).stdout.toString();
    expect(listed).toContain('/tools/bootchain/own/loader.c');
    expect(listed).toContain('/README.md');
    expect(listed).toContain('/tools/rootfs/build.sh');

    expect(check({ commit: build.built })).toThrow('has no commit');
    expect(check({ commit: build.commit.slice(0, 12) })).toThrow('not a full commit id');
    expect(check({ publicRepo: at('local'), commit: build.built })).toThrow('is not a clone of');
    expect(check({ wasm: 'x.wasm' })).toThrow('has no wasm/');
    for (const [name, where] of [['qemu/a.c', 'qemu/'], ['scripts/new.sh', 'scripts/'], ['wasm/x', 'wasm/'], ['tools/bootchain/own/loader.c', 'tools/bootchain/'],
      ['tools/rootfs/build.sh', 'tools/rootfs/'], ['tools/rootfs/patches/busybox/1.patch', 'tools/rootfs/'], ['firmware/eboard_iap/a.c', 'firmware/']] as const) {
      const id = commit('public', { [name]: 'changed' });
      expect(check({ commit: id })).toThrow('is neither on the public main branch nor the public tag packs-1');
      publish(id);
      expect(check({ commit: id })).toThrow(new RegExp(`differs from ${build.built} in ${where}$`));
      git(at('public'), 'reset', '-q', '--hard', build.commit);
    }
    // Other directories may differ.
    const other = commit('public', { 'web/x.ts': 'x' });
    publish(other);
    expect(check({ commit: other })).not.toThrow();
    // Before main moves, the commit is public as the tag of the release. A tag of the clone is not.
    const next = commit('public', { 'web/x.ts': 'y' });
    git(at('public'), 'tag', 'packs-1', next);
    expect(check({ commit: next })).toThrow('nor the public tag packs-1');
    git(at('public'), 'update-ref', 'refs/remotes/origin/tags/packs-2', next);
    expect(check({ commit: next })).toThrow('nor the public tag packs-1');
    git(at('public'), 'update-ref', 'refs/remotes/origin/tags/packs-1', next);
    expect(check({ commit: next })).not.toThrow();
    expect(check({ commit: commit('public', { 'web/x.ts': 'z' }) })).toThrow('nor the public tag packs-1');
  });

  test('no build script takes files from another repository of ours', () => {
    const check = (file: string, line: string) => () => {
      const id = commit('public', { [file]: line });
      publish(id);
      checkPublicCommit({ ...build, built: commit('local', { [file]: line }), commit: id }, 'packs-1');
    };
    for (const [file, line] of [
      ['tools/rootfs/build.sh', 'url=https://github.com/maci0/ad5m-decomp.git'], ['tools/rootfs/build.sh', 'git clone git@github.com:maci0/other'],
      ['tools/rootfs/Dockerfile', 'ADD https://github.com/maci0/ad5m-decomp.git /src'], ['tools/bootchain/sources.tsv', 'a\thttps://codeload.github.com/maci0/ad5m-decomp/zip/1'],
    ] as const) {
      expect(check(file, line)).toThrow(`another repository of ours, which the release lacks: ${file}:${line}`);
      expect(check(file, '')).not.toThrow();
    }
    expect(check('scripts/b.sh', '  # From https://github.com/maci0/ad5m-decomp\ncurl https://github.com/maci0/ad5m-emulator/x')).not.toThrow();
    // What optee.sh takes is in the release: the archive of OP-TEE is made of it.
    const line = readFileSync(join(import.meta.dir, '../bootchain/own/optee.sh'), 'utf8').split('\n').find((l) => l.includes('maci0/ad5m-decomp "'))!;
    expect(check('tools/bootchain/own/optee.sh', line)).not.toThrow();
    expect(check('tools/bootchain/own/build.sh', line)).toThrow('another repository of ours');
    expect(check('tools/bootchain/own/optee.sh', line.replace('ad5m-decomp', 'other'))).toThrow('another repository of ours');
  });

  test('the licence page names the archives of U-Boot, OP-TEE and QEMU with their hashes', () => {
    const data = readFileSync(join(import.meta.dir, '../../web/src/licences/data.json'), 'utf8');
    const found = readArchives(data);
    expect([...found.qemu.keys()].map((n) => n.split('-')[0]).sort()).toEqual(['dtc', 'emscripten', 'glib', 'qemu', 'zlib']);
    // The archive that tools/bootchain/own/build.sh builds from.
    const pins = readFileSync(join(import.meta.dir, '../bootchain/sources.tsv'), 'utf8');
    expect(pins).toContain(`${found.boot.get('u-boot-2018.05-fc662c13f3fd-cut.tar.bz2')}\tu-boot-2018.05-fc662c13f3fd-cut.tar.bz2\t`);
    // Its name has the commit that optee_source.py takes the files from.
    const [, top] = /^TOP = "(.+)"$/m.exec(readFileSync(join(import.meta.dir, '../bootchain/own/optee_source.py'), 'utf8'))!;
    expect(found.boot.get(`${top}.tar.bz2`)).toBe('74ab4d3691899f98133d3bdaa825cc5febb15d4633a50026c512edc3634158e0');
    expect(found.boot.size).toBe(2);
    expect(() => readArchives(data.replace(/"sha256": "e115[0-9a-f]+"/, '"other": ""'))).toThrow('libfdt: source archive without SHA-256');
  });

  /** What the build script `from` downloads with its get() and `found` does not have under that name and hash. */
  const unlisted = (from: string, found: Map<string, string>): string[] => {
    const pins = [...from.matchAll(/^\s*get (\S+) \S+ \\\n\s+([0-9a-f]{64})\b/gm)];
    expect(pins.map((m) => m[1])).toEqual([...from.matchAll(/^\s*get (\w+) /gm)].map((m) => m[1]));
    expect(pins).not.toEqual([]);
    const file: Record<string, string> = { slirp: 'libslirp', intl: 'proxy-libintl' };
    return pins.filter(([, name, hash]) => ![...found].some(([f, h]) => h === hash && /^(.+?)[-_]v?[0-9a-f]+[._]/.exec(f)?.[1] === (file[name!] ?? name))).map((m) => m[1]!);
  };

  const ports = join(import.meta.dir, '../../scripts/port/libs.sh');
  // It comes with the branch of the QEMU for these systems.
  test.skipIf(!existsSync(ports))('a release has the source of every library in the QEMU for Windows and macOS', () => {
    const { windows, macos } = readArchives(readFileSync(join(import.meta.dir, '../../web/src/licences/data.json'), 'utf8'));
    // The build of glib needs these two, and nothing of them is in the programs.
    for (const found of [windows, macos]) expect(unlisted(readFileSync(ports, 'utf8'), found)).toEqual(['pcre2', 'ffi']);
  });

  test('a release has the source of every library in the native QEMU', () => {
    rmSync(at('src', 'libslirp-1.tar.gz'));
    expect(() => stagePacks('packs-1', at('r'), at('src'), [['5.2.0', at('a')]], build)).toThrow('libslirp-1.tar.gz is missing');
    const found = readArchives(readFileSync(join(import.meta.dir, '../../web/src/licences/data.json'), 'utf8')).native;
    // What the container downloads and has from Debian, and what the QEMU build downloads.
    const from = readFileSync(join(import.meta.dir, '../../scripts/bundle/Dockerfile'), 'utf8');
    expect(unlisted(from, found)).toEqual([]);
    const debian = [...from.matchAll(/libc6-dev\)" = (\S+)|gcc-14\)" = (\S+)/g)].map((m) => (m[1] ? `glibc_${m[1]}` : `gcc-14_${m[2]}`).replaceAll('+', '_'));
    expect(debian).toHaveLength(2);
    for (const version of debian) expect([...found.keys()]).toContain(`${version}.debian.tar.xz`);
    expect([...found.keys()].map((n) => n.split(/[-_]/)[0]).sort()).toEqual(['dtc', 'gcc', 'gcc', 'glib', 'glibc', 'glibc', 'libslirp', 'musl', 'pcre2', 'qemu', 'zlib']);
  });

  test('a recipe for local use, or of another pack, is neither staged nor fetched', () => {
    const stage = (from: string) => () => stagePacks('packs-1', at('out'), at('src'), [['5.2.0', from]], build);
    expect(stage(writePack('unproven', { local_only: true }))).toThrow('local_only');
    const mixed = writePack('mixed');
    writeFileSync(join(mixed, 'base.pack'), readFileSync(at('a', 'base.pack')));
    expect(stage(mixed)).toThrow('differs from its recipe');
    expect(stage(at('b'))).toThrow('recipe is not for firmware 5.2.0');
  });

  test('the list needs a release and sources for every pack', () => {
    const text = (change: object) => JSON.stringify({ ...list, ...change });
    expect(() => parsePacks(text({ release: null }))).toThrow('without a release');
    const part = { size: 1, sha256: hash('x') };
    const qemu = { js: part, wasm: part, bootloader: part };
    expect(() => parsePacks(text({ release: null, packs: [], sources: [], qemu }))).toThrow('without a release');
    expect(() => parsePacks(text({ qemu: { ...qemu, bootloader: undefined } }))).toThrow('bad QEMU entry');
    expect(parsePacks(text({ qemu: { ...qemu, emmc: 'hs200', timed: true } })).qemu).toMatchObject({ emmc: 'hs200', timed: true });
    expect(() => parsePacks(text({ qemu: { ...qemu, timed: 'on' } }))).toThrow('unknown value');
    expect(() => parsePacks(text({ qemu: { ...qemu, emmc: 'hs200,x=y' } }))).toThrow('unknown mode of the eMMC');
    expect(() => parsePacks(text({ sources: [] }))).toThrow('without their source');
    expect(() => parsePacks(text({ release: '../x' }))).toThrow('without a release');
    expect(() => parsePacks(text({ sources: [{ ...list.sources[0], name: '../x' }] }))).toThrow('bad source');
    expect(() => parsePacks(text({ packs: [list.packs[0], list.packs[0]] }))).toThrow('twice');
  });

  test('the mode of the eMMC is written only for a QEMU that has it, and not for the releases before', () => {
    releaseQemu();
    const next = (out: string) => () => stagePacks('packs-2', at(out), at('src'), [['5.2.0', at('a')], ['5.1.9', at('b')]], { ...build, previous: list, emmc: 'hs200' });
    expect(next('without')).toThrow('--emmc needs a QEMU that has the property');
    writeFileSync(at('vm', 'qemu-system-arm.wasm'), 'wasm: ad5m: emmc can only be hs200');
    const made = next('with')();
    expect(made.qemu?.emmc).toBe('hs200');
    expect(made.qemu?.timed).toBeUndefined();
    expect(made.earlier?.map((r) => r.qemu?.emmc)).toEqual([undefined]);
  });

  test('the transfer times are written only for a QEMU that has them, and not for the releases before', () => {
    releaseQemu();
    const next = (out: string) => () => stagePacks('packs-2', at(out), at('src'), [['5.2.0', at('a')], ['5.1.9', at('b')]], { ...build, previous: list, timed: true });
    expect(next('without')).toThrow('--timed needs a QEMU that has the properties');
    writeFileSync(at('vm', 'qemu-system-arm.wasm'), 'wasm: t113-regs/ths-heat');
    const made = next('with')();
    expect([made.qemu?.emmc, made.qemu?.timed]).toEqual([undefined, true]);
    expect(made.earlier?.map((r) => r.qemu?.timed)).toEqual([undefined]);
  });

  /** Release packs-2 after packs-1: pack a stays, pack b and the QEMU build are new. */
  function releaseNext(): { old: PublishedPacks; oldMachine: string; machine: string } {
    const oldMachine = releaseQemu();
    const old = list;
    writeFileSync(at('vm', 'eboard_iap_64k.bin'), 'boot 2');
    list = stagePacks('packs-2', at('packs-2'), at('src'), [['5.2.0', at('a')], ['5.1.9', at('b')]], { ...build, previous: old });
    const machine = machineDir(list.qemu!);
    writeFileSync(at('site', 'assets', 'index.js'), machine);
    return { old, oldMachine, machine };
  }

  test('the site keeps the directories of earlier releases', async () => {
    const { old, oldMachine, machine } = releaseNext();
    expect(list.earlier).toEqual([old]);
    expect(machine).not.toBe(oldMachine);
    expect(machineEnv(list)).toBe(`VITE_MACHINE=${machine}\n`);
    // The page knows its emulator by this name, without loading it.
    expect(await publishedWasm(machine, list)).toBe(hash('wasm'));
    expect(await publishedWasm('machine-0123456789ab/', list)).toBeNull();
    expect(publishedFirmware(list).length).toBe(2);
    expect(await get()).toEqual([packDir(list.packs[0]!), packDir(list.packs[1]!), machine, oldMachine]);
    expect(readFileSync(at('site', oldMachine, 'eboard_iap_64k.bin'), 'utf8')).toBe('boot');
    expect(readFileSync(at('site', machine, 'eboard_iap_64k.bin'), 'utf8')).toBe('boot 2');
    // The pack that both have is loaded once.
    expect(requests.filter((r) => r.endsWith('base-5.2.0.pack'))).toEqual(['packs-2/base-5.2.0.pack']);
    // The licence page names newer archives than an earlier release has.
    list.earlier![0]!.sources.find((s) => s.name === 'u-boot.zip')!.sha256 = hash('older');
    await get();
    const third = stagePacks('packs-3', at('packs-3'), at('src'), [['5.2.0', at('a')]], { ...build, previous: list });
    expect(third.earlier?.map((r) => r.release)).toEqual(['packs-2', 'packs-1']);
    expect(third.earlier?.some((r) => 'earlier' in r)).toBe(false);
  });

  test('an emulator is replaced only by a declaration, which later releases keep', async () => {
    releaseQemu();
    const old = list;
    writeFileSync(at('vm', 'qemu-system-arm.wasm'), 'repaired');
    const stage = (out: string, more: Partial<Build>) => stagePacks(out, at(out), at('src'), [['5.2.0', at('a')], ['5.1.9', at('b')]], { ...build, previous: old, ...more });
    expect(stage('packs-2', {}).successors).toBeUndefined();
    const next = stage('packs-3', { replaces: ['packs-1'] });
    const [from, to] = [old, next].map((l) => machineIn(machineDir(l.qemu!))!) as [string, string];
    expect(next.successors).toEqual([{ from, to }]);
    // The entry of the release before is the same but for its place, and the site has both emulators and one of each pack.
    expect(next.earlier).toEqual([old]);
    expect(await successorOf(machineDir(old.qemu!), next)).toBe(machineDir(next.qemu!));
    writeFileSync(at('vm', 'qemu-system-arm.wasm'), 'a later one');
    const third = stage('packs-4', { previous: next });
    expect(third.successors).toEqual([{ from, to }]);
    expect(third.earlier!.map((r) => [r.release, 'successors' in r])).toEqual([['packs-3', false], ['packs-1', false]]);
    // The same release cannot replace itself, one that is not listed or without an emulator of its own.
    expect(() => stage('packs-5', { replaces: ['packs-9'] })).toThrow('--replaces packs-9: the list of --previous has no such release');
    expect(() => stage('packs-6', { replaces: ['packs-1'], wasm: undefined })).toThrow('--replaces packs-1: needs --qemu');
    for (const out of ['packs-5', 'packs-6']) expect(existsSync(at(out, 'published-packs.json'))).toBe(false);
    writeFileSync(at('vm', 'eboard_iap_64k.bin'), 'boot 2');
    expect(() => stage('packs-7', { replaces: ['packs-1'] })).toThrow('has another bootloader, eMMC mode or timing than');
  });

  test('a release with HS200 and transfer times replaces no emulator without them, and keeps the declarations before it', async () => {
    releaseQemu();
    const old = list;
    writeFileSync(at('vm', 'qemu-system-arm.wasm'), 'repaired');
    const stage = (out: string, more: Partial<Build>) => stagePacks(out, at(out), at('src'), [['5.2.0', at('a')], ['5.1.9', at('b')]], { ...build, previous: old, ...more });
    const repaired = stage('packs-2', { replaces: ['packs-1'] });
    const both = { previous: repaired, emmc: 'hs200', timed: true } as const;
    writeFileSync(at('vm', 'qemu-system-arm.wasm'), 'wasm: ad5m: emmc can only be hs200 t113-regs/ths-heat');
    const next = stage('packs-3', both);
    expect(next.qemu).toMatchObject({ emmc: 'hs200', timed: true });
    expect(next.successors).toEqual(repaired.successors!);
    expect(next.earlier!.map((r) => [r.qemu?.emmc, r.qemu?.timed])).toEqual([[undefined, undefined], [undefined, undefined]]);
    expect(await successorOf(machineDir(old.qemu!), next)).toBe(machineDir(repaired.qemu!));
    for (const [out, more] of [['packs-4', both], ['packs-5', { ...both, timed: false }], ['packs-6', { ...both, emmc: undefined }]] as const)
      expect(() => stage(out, { ...more, replaces: ['packs-2'] })).toThrow('has another bootloader, eMMC mode or timing than');
    // Between two that have both it is allowed.
    writeFileSync(at('vm', 'qemu-system-arm.wasm'), 'repaired: ad5m: emmc can only be hs200 t113-regs/ths-heat');
    expect(stage('packs-7', { ...both, previous: next, replaces: ['packs-3'] }).successors).toHaveLength(2);
  });

  test('a declaration whose emulators are not listed, or whose row has no end, stops everything', () => {
    releaseQemu();
    const entry = (release: string, wasm: string) => ({ ...list, release, qemu: { ...list.qemu!, wasm: { size: 1, sha256: hash(wasm) } } });
    const [a, b, c] = [entry('r-3', '3'), entry('r-2', '2'), entry('r-1', '1')] as const;
    const name = (r: PublishedPacks) => machineIn(machineDir(r.qemu!))!;
    const text = (...successors: unknown[]) => () => parsePacks(JSON.stringify({ ...a, earlier: [b, c], successors }));
    expect(text({ from: name(c), to: name(b) }, { from: name(b), to: name(a) })().successors).toHaveLength(2);
    expect(text({ from: name(c), to: '0'.repeat(12) })).toThrow(`no listed release has the emulator ${'0'.repeat(12)}`);
    expect(text({ from: '0'.repeat(12), to: name(a) })).toThrow('no listed release has');
    expect(text(null)).toThrow('no listed release has');
    expect(text({ from: name(c), to: name(b) }, { from: name(b), to: name(c) })).toThrow('have no end');
    expect(text({ from: name(c), to: name(c) })).toThrow('have no end');
    expect(text({ from: name(c), to: name(b) }, { from: name(c), to: name(a) })).toThrow('has two successors');
    expect(text({ from: name(a), to: name(b) })).toThrow('of the present release has a successor');
    expect(() => parsePacks(JSON.stringify({ ...a, earlier: [b, c], successors: {} }))).toThrow('successors is not a list');
    expect(() => parsePacks(JSON.stringify({ ...a, earlier: [{ ...b, successors: [] }] }))).toThrow('has a list of its own');
  });

  test('stage stops if the new list lacks the release that is live', () => {
    const { old } = releaseNext();
    const pages = commit('public', { 'web/src/disk/published-packs.json': JSON.stringify(list) });
    publish(pages);
    const third = (previous?: PublishedPacks) => stagePacks('packs-3', at('packs-3'), at('src'), [['5.2.0', at('a')]], { ...build, commit: pages, previous });
    expect(() => third()).toThrow('the public main branch has release packs-2, add its list with --previous');
    expect(() => third(old)).toThrow('the public main branch has release packs-2, the list of --previous (packs-1) lacks it');
    expect(readdirSync(at('packs-3'))).toEqual([]);
    expect(third(list).earlier?.map((r) => r.release)).toEqual(['packs-2', 'packs-1']);
  });

  test('a missing or changed file of an earlier release stops it and leaves nothing', async () => {
    releaseNext();
    for (const name of ['qemu-system-arm.wasm', 'busybox.tar.bz2']) {
      const good = readFileSync(at('release', name));
      rmSync(at('release', name));
      await expect(get()).rejects.toThrow(`packs-1/${name}: HTTP 404`);
      writeFileSync(at('release', name), good);
    }
    writeFileSync(at('release', 'eboard_iap_64k.bin'), 'toob');
    await expect(get()).rejects.toThrow('packs-1/eboard_iap_64k.bin: SHA-256 differs');
    list.earlier![0]!.packs[0]!.pack.size++;
    await expect(get()).rejects.toThrow('two releases have different files');
    expect(readdirSync(at('site'))).toEqual(['assets']);
  });

  test('a site near the limit of Pages stops before any download', async () => {
    const { oldMachine } = releaseNext();
    const { wasm } = list.earlier![0]!.qemu!;
    const others = (await get()).length;
    expect(others).toBe(4);
    const size = readdirSync(at('site'), { recursive: true, encoding: 'utf8' })
      .reduce((sum, f) => sum + (statSync(at('site', f)).isFile() ? statSync(at('site', f)).size : 0), 0);
    requests = [];
    // One byte over the limit, then exactly at it, where the size of the file is what is wrong.
    wasm.size += MAX_SITE - size + 1;
    await expect(get()).rejects.toThrow('the site would have 901 MB, more than our limit of 900 MB');
    expect(requests).toEqual([]);
    wasm.size--;
    await expect(get()).rejects.toThrow('qemu-system-arm.wasm: 4 bytes, expected');
    expect(existsSync(at('site', oldMachine))).toBe(false);
  });

  test('an earlier release is complete, named once and has no list of its own', () => {
    const { old } = releaseNext();
    const text = (...earlier: unknown[]) => JSON.stringify({ ...list, earlier });
    expect(parsePacks(text(old)).earlier).toEqual([old]);
    expect(() => parsePacks(text(old, old))).toThrow('a release is listed twice');
    expect(() => parsePacks(text({ ...old, release: 'packs-2' }))).toThrow('a release is listed twice');
    expect(() => parsePacks(text({ ...old, earlier: [] }))).toThrow('has a list of its own');
    expect(() => parsePacks(text({ ...old, packs: [], qemu: undefined }))).toThrow('has no files for the site');
    expect(() => parsePacks(text({ ...old, commit: undefined }))).toThrow('packs-1: the commit of our own source is not named');
    expect(() => parsePacks(text({ ...old, release: null }))).toThrow('without a release');
    expect(() => parsePacks(text(null))).toThrow('unknown format');
    expect(() => parsePacks(JSON.stringify({ ...list, earlier: {} }))).toThrow('not a list');
  });

  test('the committed list is valid', async () => {
    const committed = parsePacks(readFileSync(join(import.meta.dir, '../../web/src/disk/published-packs.json'), 'utf8'));
    if (committed.packs.length === 0) expect(await fetchPacks(committed, at('site'), archives)).toEqual([]);
  });
});

test('a download that stands still fails and says so', async () => {
  const still = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)); } })) });
  try {
    const url = `http://127.0.0.1:${still.port}/base.pack`;
    await expect(download(url, { size: 20, sha256: '' }, 60_000, 200)).rejects.toThrow(`${url} could not be downloaded: nothing came for 0.2 s`);
  } finally {
    await still.stop(true);
  }
});
