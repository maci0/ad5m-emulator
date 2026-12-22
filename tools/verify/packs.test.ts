// The way of a base pack from a release into the site, with a local server in
// place of GitHub.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { publishedFirmware, type PublishedPacks } from '../../web/src/disk/published.ts';
import { type Archives, type Build, checkPublicCommit, fetchPacks, ownSource, parsePacks, readArchives, stagePacks } from './packs.ts';

let dir = '';
let server: ReturnType<typeof Bun.serve>;
let list: PublishedPacks;
const at = (...p: string[]) => join(dir, ...p);

function writePack(name: string, change: object = {}): string {
  const chunks = ['one', 'two'].map((t) => gzipSync(`${name} ${t}`));
  let off = 0;
  const table = chunks.map((c) => {
    const row = { off, comp_len: c.length, comp_sha256: createHash('sha256').update(c).digest('hex') };
    off += c.length;
    return row;
  });
  mkdirSync(at(name));
  writeFileSync(at(name, 'base.pack'), Buffer.concat(chunks));
  writeFileSync(at(name, 'recipe.json'), JSON.stringify({ version: 2, local_only: false, base: { pack_size: off, chunks: table }, ...change }));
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

const SOURCES = { 'qemu/a.c': 'a', 'scripts/b.sh': 'b', 'tools/bootchain/own/loader.c': 'l' };
let build: Build;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-packs-'));
  mkdirSync(at('src'));
  mkdirSync(at('site'));
  writeFileSync(at('src', 'busybox.tar.bz2'), 'source');
  writeFileSync(at('src', 'u-boot.zip'), 'u-boot.zip');
  for (const repo of ['local', 'public']) git(dir, 'init', '-q', repo);
  git(at('public'), 'remote', 'add', 'origin', 'https://github.com/maci0/ad5m-emulator.git');
  build = {
    archives, repo: at('local'), publicRepo: at('public'),
    built: commit('local', { ...SOURCES, 'tools/rootfs/patches/ad5m-decomp/1.patch': 'held back' }),
    commit: commit('public', { ...SOURCES, 'README.md': 'a snapshot' }),
  };
  publish(build.commit);
  list = stagePacks('packs-1', at('release'), at('src'), [['5.2.0', writePack('a')], ['5.1.9', writePack('b')]], build);
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) {
      const name = new URL(req.url).pathname.replace('/packs-1/', '');
      return existsSync(at('release', name)) ? new Response(readFileSync(at('release', name))) : new Response(null, { status: 404 });
    },
  });
});
afterEach(async () => {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const named = (...names: string[]) => new Map(names.map((name) => [name, hash(name)]));
const archives: Archives = { boot: named('u-boot.zip'), qemu: named('qemu-1.tar.xz', 'dtc-1.tar.gz') };
const get = () => fetchPacks(list, at('site'), archives, `http://127.0.0.1:${server.port}/`);

describe('packs', () => {
  test('the staged files reach the address the page asks for', async () => {
    expect(readdirSync(at('release')).sort()).toEqual([
      ownSource(build.commit), 'base-5.1.9.pack', 'base-5.2.0.pack', 'busybox.tar.bz2', 'published-packs.json',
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
    rmSync(at('src', 'u-boot.zip'));
    expect(stage('r2')).toThrow('u-boot.zip is missing');
    expect(existsSync(at('r2', 'published-packs.json'))).toBe(false);
  });

  test('a site with QEMU needs the pinned build and all of its source', async () => {
    const wasm = at('site', 'vm', 'qemu-system-arm.wasm');
    mkdirSync(at('site', 'vm'));
    writeFileSync(wasm, 'wasm');
    const js = at('site', 'vm', 'qemu-system-arm.js');
    writeFileSync(js, 'js');
    await expect(get()).rejects.toThrow('qemu-system-arm.wasm is not the pinned build');

    commit('local', { 'wasm/build.sh': 'w' });
    build = { ...build, wasm, built: git(at('local'), 'rev-parse', 'HEAD'), commit: commit('public', { 'wasm/build.sh': 'w' }) };
    publish(build.commit);
    const stage = (out: string) => stagePacks('packs-1', at(out), at('src'), [['5.2.0', at('a')]], build);
    writeFileSync(at('src', 'qemu-1.tar.xz'), 'other');
    expect(() => stage('r1')).toThrow(/qemu-1\.tar\.xz has SHA-256 .*; dtc-1\.tar\.gz is missing/);
    for (const name of archives.qemu.keys()) writeFileSync(at('src', name), name);
    list = stage('r2');
    expect(list.commit).toBe(build.commit);
    expect(list.qemu).toEqual({ wasm: { size: 4, sha256: hash('wasm') }, js: { size: 2, sha256: hash('js') } });
    expect(list.sources.find((s) => s.name === ownSource(build.commit))).toEqual(stage('r3').sources.at(-1));

    // The server still offers the first release, without the new archives.
    await expect(get()).rejects.toThrow('HTTP 404');
    for (const f of readdirSync(at('r2'))) writeFileSync(at('release', f), readFileSync(at('r2', f)));
    expect(await get()).toHaveLength(1);
    writeFileSync(wasm, 'newer');
    await expect(get()).rejects.toThrow('qemu-system-arm.wasm is not the pinned build');
    writeFileSync(wasm, 'wasm');
    writeFileSync(js, 'newer');
    await expect(get()).rejects.toThrow('qemu-system-arm.js is not the pinned build');
    rmSync(js);
    await expect(get()).rejects.toThrow('qemu-system-arm.js is not the pinned build');
    writeFileSync(js, 'js');
    list.sources = list.sources.filter((s) => s.name !== 'dtc-1.tar.gz');
    await expect(get()).rejects.toThrow('dtc-1.tar.gz is missing');
  });

  test('our own source is a public commit with the source that was built', () => {
    const check = (change: Partial<Build>) => () => checkPublicCommit({ ...build, ...change });
    expect(check({})).not.toThrow();
    const listed = Bun.spawnSync(['tar', '-tzf', at('release', ownSource(build.commit))]).stdout.toString();
    expect(listed).toContain('/tools/bootchain/own/loader.c');
    expect(listed).toContain('/README.md');
    expect(listed).not.toContain('ad5m-decomp');

    expect(check({ commit: build.built })).toThrow('has no commit');
    expect(check({ commit: build.commit.slice(0, 12) })).toThrow('not a full commit id');
    expect(check({ publicRepo: at('local'), commit: build.built })).toThrow('is not a clone of');
    expect(check({ wasm: 'x.wasm' })).toThrow('has no wasm/');
    for (const [name, where] of [['qemu/a.c', 'qemu/'], ['scripts/new.sh', 'scripts/'], ['wasm/x', 'wasm/'], ['tools/bootchain/own/loader.c', 'tools/bootchain/']] as const) {
      const id = commit('public', { [name]: 'changed' });
      expect(check({ commit: id })).toThrow('is not on the public main branch');
      publish(id);
      expect(check({ commit: id })).toThrow(new RegExp(`differs from ${build.built} in ${where}$`));
      git(at('public'), 'reset', '-q', '--hard', build.commit);
    }
    // Other directories may differ, held back files may not be there at all.
    const other = commit('public', { 'web/x.ts': 'x' });
    publish(other);
    expect(check({ commit: other })).not.toThrow();
    const held = commit('public', { 'tools/rootfs/patches/ad5m-decomp/1.patch': 'held back' });
    publish(held);
    expect(check({ commit: held })).toThrow('held back: tools/rootfs/patches/ad5m-decomp/1.patch');
  });

  test('the licence page names the archives of U-Boot and QEMU with their hashes', () => {
    const data = readFileSync(join(import.meta.dir, '../../web/src/licences/data.json'), 'utf8');
    const found = readArchives(data);
    expect([...found.qemu.keys()].map((n) => n.split('-')[0]).sort()).toEqual(['dtc', 'emscripten', 'glib', 'qemu', 'zlib']);
    // The archive that tools/bootchain/own/build.sh builds from.
    const pins = readFileSync(join(import.meta.dir, '../bootchain/sources.tsv'), 'utf8');
    expect(pins).toContain(`${found.boot.get('u-boot-2018.05-fc662c13f3fd-cut.tar.bz2')}\tu-boot-2018.05-fc662c13f3fd-cut.tar.bz2\t`);
    expect(found.boot.size).toBe(1);
    expect(() => readArchives(data.replace(/"sha256": "e115[0-9a-f]+"/, '"other": ""'))).toThrow('libfdt: source archive without SHA-256');
  });

  test('a recipe for local use, or of another pack, is neither staged nor fetched', () => {
    const stage = (from: string) => () => stagePacks('packs-1', at('out'), at('src'), [['5.2.0', from]], build);
    expect(stage(writePack('unproven', { local_only: true }))).toThrow('local_only');
    const mixed = writePack('mixed');
    writeFileSync(join(mixed, 'base.pack'), readFileSync(at('a', 'base.pack')));
    expect(stage(mixed)).toThrow('differs from its recipe');
  });

  test('the list needs a release and sources for every pack', () => {
    const text = (change: object) => JSON.stringify({ ...list, ...change });
    expect(() => parsePacks(text({ release: null }))).toThrow('without a release');
    expect(() => parsePacks(text({ sources: [] }))).toThrow('without their source');
    expect(() => parsePacks(text({ release: '../x' }))).toThrow('without a release');
    expect(() => parsePacks(text({ sources: [{ ...list.sources[0], name: '../x' }] }))).toThrow('bad source');
    expect(() => parsePacks(text({ packs: [list.packs[0], list.packs[0]] }))).toThrow('twice');
  });

  test('the committed list is valid', async () => {
    const committed = parsePacks(readFileSync(join(import.meta.dir, '../../web/src/disk/published-packs.json'), 'utf8'));
    if (committed.packs.length === 0) expect(await fetchPacks(committed, at('site'), archives)).toEqual([]);
  });
});
