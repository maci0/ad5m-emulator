// The way of a base pack from a release into the site, with a local server in
// place of GitHub.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { publishedFirmware, type PublishedPacks } from '../../web/src/disk/published.ts';
import { fetchPacks, ownSource, parsePacks, qemuArchives, stagePacks } from './packs.ts';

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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-packs-'));
  mkdirSync(at('src'));
  mkdirSync(at('site'));
  writeFileSync(at('src', 'busybox.tar.bz2'), 'source');
  list = stagePacks('packs-1', at('release'), at('src'), [['5.2.0', writePack('a')], ['5.1.9', writePack('b')]]);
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
const archives = new Map(['qemu-1.tar.xz', 'dtc-1.tar.gz'].map((name) => [name, hash(name)]));
const get = () => fetchPacks(list, at('site'), archives, `http://127.0.0.1:${server.port}/`);

describe('packs', () => {
  test('the staged files reach the address the page asks for', async () => {
    expect(readdirSync(at('release')).sort()).toEqual([
      'base-5.1.9.pack', 'base-5.2.0.pack', 'busybox.tar.bz2', 'published-packs.json', 'recipe-5.1.9.json', 'recipe-5.2.0.json',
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

  test('a site with QEMU needs the pinned build and all of its source', async () => {
    const repo = join(import.meta.dir, '../..');
    const commit = Bun.spawnSync(['git', '-C', repo, 'rev-parse', 'HEAD']).stdout.toString().trim();
    const wasm = at('site', 'vm', 'qemu-system-arm.wasm');
    mkdirSync(at('site', 'vm'));
    writeFileSync(wasm, 'wasm');
    await expect(get()).rejects.toThrow('does not name the commit');

    const stage = (out: string) => stagePacks('packs-1', at(out), at('src'), [['5.2.0', at('a')]], { wasm, commit, archives, repo });
    writeFileSync(at('src', 'qemu-1.tar.xz'), 'other');
    expect(() => stage('r1')).toThrow(/qemu-1\.tar\.xz has SHA-256 .*; dtc-1\.tar\.gz is missing/);
    for (const name of archives.keys()) writeFileSync(at('src', name), name);
    list = stage('r2');
    expect(list.qemu).toEqual({ commit, wasm: { size: 4, sha256: hash('wasm') } });
    expect(list.sources.find((s) => s.name === ownSource(commit))).toEqual(stage('r3').sources.at(-1));

    // The server still offers the first release, without the new archives.
    await expect(get()).rejects.toThrow('HTTP 404');
    for (const f of readdirSync(at('r2'))) writeFileSync(at('release', f), readFileSync(at('r2', f)));
    expect(await get()).toHaveLength(1);
    writeFileSync(wasm, 'newer');
    await expect(get()).rejects.toThrow('qemu-system-arm.wasm is not the pinned build');
    writeFileSync(wasm, 'wasm');
    list.sources = list.sources.filter((s) => s.name !== ownSource(commit));
    await expect(get()).rejects.toThrow(`${ownSource(commit)} is missing`);
  });

  test('the licence page names the QEMU archives with their hashes', () => {
    const data = readFileSync(join(import.meta.dir, '../../web/src/licences/data.json'), 'utf8');
    expect([...qemuArchives(data).keys()].map((n) => n.split('-')[0]).sort()).toEqual(['dtc', 'emscripten', 'glib', 'qemu', 'zlib']);
    expect(() => qemuArchives(data.replace(/"sha256": "e115[0-9a-f]+"/, '"other": ""'))).toThrow('libfdt: source archive without SHA-256');
  });

  test('a recipe for local use, or of another pack, is neither staged nor fetched', () => {
    const stage = (from: string) => () => stagePacks('packs-1', at('out'), at('src'), [['5.2.0', from]]);
    expect(stage(writePack('local', { local_only: true }))).toThrow('local_only');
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
