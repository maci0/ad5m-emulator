// local.ts with a small release and package from a local server that counts.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { PinnedFile } from '../web/src/disk/published.ts';
import type { DiskRecipe } from '../web/src/disk/resolver.ts';
import { servePage } from './bridge/live.ts';
import { cacheDir, getDisk, getFiles, getMachine, openSource, siteFiles, type Source } from './local.ts';

const VERSION = '5.2.0';
const SECTOR = 512;
const CHUNK = 4096;
const SCRATCH = resolve(import.meta.dir, '../.scratch');
const sha = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');
const pin = (d: Uint8Array): PinnedFile => ({ size: d.length, sha256: sha(d) });
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8) * 7 + seed) & 0xff);

const base = bytes(2 * CHUNK, 1);
const ota = bytes(3 * CHUNK, 2);
let dir = '';
let out = '';
let server: ReturnType<typeof Bun.serve>;
let served: Map<string, Uint8Array>;
let requests: string[] = [];
let source: Source;

beforeEach(() => {
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(join(SCRATCH, 'localtest-'));
  out = join(dir, 'out');
  requests = [];
  served = new Map();
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const name = new URL(req.url).pathname.slice(1);
      requests.push(name);
      const data = served.get(name);
      if (!data) return new Response(null, { status: 404 });
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
      return range ? new Response(data.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 }) : new Response(data.slice());
    },
  });

  const chunks = [0, 1].map((id) => ({ id, raw: base.slice(id * CHUNK, (id + 1) * CHUNK) })).map(({ id, raw }) => ({ id, raw, comp: Bun.gzipSync(raw) }));
  let off = 0;
  const listed = chunks.map(({ id, raw, comp }) => {
    const c = { id, off, comp_len: comp.length, raw_len: raw.length, raw_sha256: sha(raw), comp_sha256: sha(comp) };
    off += comp.length;
    return c;
  });
  const pack = Buffer.concat(chunks.map((c) => c.comp));
  const recipe = {
    version: 2, local_only: false, sector_size: SECTOR, disk_size: 100 * SECTOR,
    ota: {
      size: ota.length, sha256: sha(ota), chunk_bytes: CHUNK, chunks: [0, 1, 2].map((i) => sha(ota.slice(i * CHUNK, (i + 1) * CHUNK))),
      sources: [{ id: 'archive', label: 'Archive', url: `${server.url.href}ota.tgz`, kind: 'archive' }],
    },
    base: { chunk_bytes: CHUNK, pack_size: pack.length, chunks: listed },
    extents: [
      { start: 0, count: 16, src: 'base', off: 0 },
      { start: 16, count: 40, src: 'zero', off: 0 },
      { start: 56, count: 24, src: 'ota', off: 0 },
      { start: 80, count: 20, src: 'zero', off: 0 },
    ],
  };
  const text = Buffer.from(JSON.stringify(recipe));
  const parts = { js: bytes(50, 3), wasm: bytes(60, 4), bootloader: bytes(70, 5) };
  for (const [name, data] of [[`recipe-${VERSION}.json`, text], [`base-${VERSION}.pack`, pack], ['ota.tgz', ota],
    ['qemu-system-arm.js', parts.js], ['qemu-system-arm.wasm', parts.wasm], ['eboard_iap_64k.bin', parts.bootloader]] as const) served.set(name, data);
  const list = {
    release: 'test', packs: [{ version: VERSION, recipe: pin(text), pack: pin(pack) }], sources: [{ name: 'source.tar', ...pin(bytes(9, 9)) }],
    qemu: { js: pin(parts.js), wasm: pin(parts.wasm), bootloader: pin(parts.bootloader) },
  };
  writeFileSync(join(dir, 'published-packs.json'), JSON.stringify(list));
  source = { list: openSource(dir).list, base: server.url.href };
});

afterEach(async () => {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const start = async (given?: string) => {
  const files = await getFiles(source, VERSION, out, given);
  return { files, machine: await getMachine(source, ['js', 'wasm', 'bootloader'], out), disk: await getDisk(files, out) };
};
const wanted = () => {
  const d = new Uint8Array(100 * SECTOR);
  d.set(base, 0);
  d.set(ota, 56 * SECTOR);
  return sha(d);
};
const damage = (path: string, at: number) => {
  const d = readFileSync(path);
  d[at]! ^= 1;
  writeFileSync(path, d);
};
const name = (f: string) => join(out, f);

test('the second start asks for nothing and writes nothing', async () => {
  const { disk } = await start();
  expect(sha(readFileSync(disk))).toBe(wanted());
  expect(requests.length).toBeGreaterThan(5);
  const times = () => readdirSync(out).map((f) => [f, statSync(name(f)).mtimeMs]);
  const before = times();
  requests = [];
  await server.stop(true);
  await start();
  expect(requests).toEqual([]);
  expect(times()).toEqual(before);
});

for (const file of [`recipe-${VERSION}.json`, `base-${VERSION}.pack`, 'eboard_iap_64k.bin', 'ota.tgz']) {
  test(`a download with another hash is refused and not kept: ${file}`, async () => {
    const wrong = served.get(file)!.slice();
    wrong[wrong.length - 1]! ^= 1;
    served.set(file, wrong);
    await expect(start()).rejects.toThrow(/SHA-256|No source/);
    expect(readdirSync(out).filter((f) => f === file || (file === 'ota.tgz' && f.startsWith('ota')) || f.endsWith('.part') || f.startsWith('disk'))).toEqual([]);
  });
}

test('a half-written or damaged disk is written again, from the files that are there', async () => {
  const { disk } = await start();
  await server.stop(true);
  for (const spoil of [
    () => truncateSync(disk, 30 * SECTOR),
    () => damage(disk, 60 * SECTOR),
    () => rmSync(`${disk}.sha256`),
    // Stopped while writing: only the part is there.
    () => (rmSync(disk), writeFileSync(`${disk}.part`, 'half')),
  ]) {
    spoil();
    await start();
    expect(sha(readFileSync(disk))).toBe(wanted());
    expect(existsSync(`${disk}.part`)).toBe(false);
  }
});

test('a damaged download is fetched again, and only that one', async () => {
  await start();
  for (const [file, asked] of [[`base-${VERSION}.pack`, `base-${VERSION}.pack`], [`ota-${VERSION}.tgz`, 'ota.tgz']] as const) {
    damage(name(file), 100);
    writeFileSync(name(`${file}.part`), 'half');
    requests = [];
    await start();
    expect(new Set(requests)).toEqual(new Set([asked]));
  }
});

test('--ota takes the official package and refuses another file', async () => {
  const own = join(dir, 'own.tgz');
  writeFileSync(own, ota);
  await start(own);
  expect(requests).not.toContain('ota.tgz');
  damage(own, 5);
  await expect(start(own)).rejects.toThrow('is not the official package 5.2.0');
});

test('an empty list, a missing version and a release without QEMU say what is wrong', async () => {
  const empty = join(dir, 'empty.json');
  writeFileSync(empty, '{"release":null,"packs":[],"sources":[]}');
  expect(() => openSource(undefined, empty)).toThrow(/published yet[^]*--release DIR/);
  expect(() => openSource(join(dir, 'nothing'))).toThrow('packs.ts stage');
  await expect(getFiles(source, '1.0.0', out)).rejects.toThrow('It has 5.2.0.');
  const { qemu: _, ...list } = source.list;
  await expect(getMachine({ ...source, list }, ['bootloader'], out)).rejects.toThrow('no QEMU build');
});

test('a release directory is read without a server', async () => {
  for (const [file, data] of served) writeFileSync(join(dir, file), data);
  await getFiles(openSource(dir), VERSION, out, join(dir, 'ota.tgz'));
  expect(requests).toEqual([]);
});

test('the page gets its files from this computer only, isolated and by ranges', async () => {
  const { files, machine } = await start();
  const site = join(dir, 'site');
  mkdirSync(site);
  writeFileSync(join(site, 'index.html'), 'page');
  const more = siteFiles(files, machine, source.list);
  const page = servePage(site, 0, more);
  try {
    const at = (path: string, range?: string) => fetch(`http://127.0.0.1:${page.port}/${path}`, range ? { headers: { Range: range } } : {});
    const paths = [...more.keys()];
    const recipe = await (await at(paths.find((p) => p.endsWith('recipe.json'))!)).json() as DiskRecipe;
    expect(recipe.ota.sources.map((s) => [s.kind, s.url])).toEqual([['local', 'ota/5.2.0.tgz']]);
    const part = await at('ota/5.2.0.tgz', 'bytes=4096-4099');
    expect([part.status, part.headers.get('content-range'), part.headers.get('cross-origin-embedder-policy')]).toEqual([206, `bytes 4096-4099/${ota.length}`, 'require-corp']);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(ota.slice(4096, 4100));
    expect((await at('ota/5.2.0.tgz', `bytes=${ota.length}-${ota.length + 9}`)).status).toBe(416);
    expect((await at(paths.find((p) => p.endsWith('.wasm'))!)).headers.get('content-type')).toContain('application/wasm');
    expect((await at('ota/other')).status).toBe(404);
    const script = await (await at('local.js')).text();
    const told = JSON.parse(script.slice(script.indexOf('{'), script.lastIndexOf('}') + 1)) as { list: unknown; machine: string };
    expect(told.list).toEqual(source.list);
    expect(paths).toContain(`${told.machine}qemu-system-arm.wasm`);
  } finally {
    await page.stop(true);
  }
});

test('the executable keeps its files in the cache directory of the user', () => {
  expect(cacheDir('/x/cache', '/h')).toBe('/x/cache/ad5m-emulator/local');
  for (const none of [undefined, '', 'relative']) expect(cacheDir(none, '/h')).toBe('/h/.cache/ad5m-emulator/local');
});

// EXECUTABLE=build/ad5m-emulator runs these on the file of scripts/build-local.sh.
const EXECUTABLE = process.env['EXECUTABLE'];

describe.skipIf(!EXECUTABLE)('the executable', () => {
  const release = () => join(dir, 'release');
  const exe = (...args: string[]) => Bun.spawn([resolve(EXECUTABLE!), '--ota', join(release(), 'ota.tgz'), '--release', release(), ...args], {
    env: { HOME: dir }, cwd: dir, stdout: 'pipe', stderr: 'pipe', timeout: 20_000,
  });
  const kept = () => join(dir, '.cache/ad5m-emulator/local');
  const address = async (p: ReturnType<typeof exe>) => {
    let out = '';
    for await (const part of p.stdout) {
      out += new TextDecoder().decode(part);
      const url = /http:\S+/.exec(out);
      if (url) return url[0];
    }
    throw new Error(`no address: ${out}${await new Response(p.stderr).text()}`);
  };
  beforeEach(() => {
    mkdirSync(release());
    for (const [file, data] of served) writeFileSync(join(release(), file), data);
    writeFileSync(join(release(), 'published-packs.json'), readFileSync(join(dir, 'published-packs.json')));
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    test(`serves its page and the release, and ends with ${signal}`, async () => {
      const p = exe();
      const url = await address(p);
      expect(await (await fetch(url)).text()).toContain('<script src="./local.js">');
      const script = await (await fetch(`${url}local.js`)).text();
      const { machine } = JSON.parse(script.slice(script.indexOf('{'), script.lastIndexOf('}') + 1)) as { machine: string };
      expect(sha(await (await fetch(url + machine + 'qemu-system-arm.wasm')).bytes())).toBe(source.list.qemu!.wasm.sha256);
      expect((await fetch(`${url}ota/${VERSION}.tgz`, { headers: { Range: 'bytes=1-2' } })).status).toBe(206);
      p.kill(signal);
      expect(await p.exited).toBe(0);
      expect(await new Response(p.stderr).text()).toBe('');
    });
  }

  test('starts again from the files it kept', async () => {
    const first = exe();
    await address(first);
    first.kill('SIGINT');
    await first.exited;
    for (const file of served.keys()) if (file !== 'ota.tgz') rmSync(join(release(), file));
    const p = exe();
    await address(p);
    p.kill('SIGINT');
    expect(await p.exited).toBe(0);
  });

  test('refuses a file with another hash, a wrong option and a used port, in one line and without a trace', async () => {
    const says = async (code: number, words: RegExp, ...args: string[]) => {
      const p = exe(...args);
      expect(await p.exited).toBe(code);
      const text = await new Response(p.stderr).text();
      expect(text).toMatch(words);
      expect(text).not.toMatch(/^\s+at |\$bunfs/m);
    };
    await says(1, /Is port \d+ in use/, '--port', String(server.port));
    await says(2, /^Usage: ad5m-emulator/m, '--other');
    await says(1, /It has 5\.2\.0/, '1.0.0');
    rmSync(kept(), { recursive: true });
    damage(join(release(), `base-${VERSION}.pack`), 100);
    await says(1, /base-5\.2\.0\.pack.*SHA-256/);
    expect(readdirSync(kept())).toEqual([`recipe-${VERSION}.json`]);
  });
});
