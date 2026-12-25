// local.ts with a small release and package from a local server that counts.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import type { DiskRecipe } from '../web/src/disk/resolver.ts';
import { knownPacks, machineIn, type PinnedFile, type PublishedPacks, successorOf } from '../web/src/disk/published.ts';
import { fetchBytes } from '../web/src/fetch-bytes.ts';
import { servePage } from './bridge/live.ts';
import { madeWith } from './bridge/machine.ts';
import { nativeAsset, systemName } from './native.ts';
import { version } from './package.json' with { type: 'json' };
import { INSTALLERS } from '../web/src/disk/installers.ts';
import { machineDir } from './verify/packs.ts';
import { alone, BROWSER_PORT, choosePrinter, controllerWarning, keptDisk, describe as describeFile, forgeX, getDisk, getFiles, getMachine, hold, keptDisks, needPort, olderEmulators, openSource, others, recipeOf, reset, siteFiles, type Source } from './local.ts';

const VERSION = '5.2.0';
/** As in the archive: the end of the address names the version. */
const OTA = `Adventurer5MPro-${VERSION}.tgz`;
const SECTOR = 512;
const CHUNK = 4096;
const SCRATCH = resolve(import.meta.dir, '../.scratch');
const sha = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');
const pin = (d: Uint8Array): PinnedFile => ({ size: d.length, sha256: sha(d) });
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8) * 7 + seed) & 0xff);

// A busy build machine needs more than the default five seconds for the disk and the downloads.
setDefaultTimeout(60_000);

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
      sources: [{ id: 'archive', label: 'Archive', url: `${server.url.href}${OTA}`, kind: 'archive' }],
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
  for (const [name, data] of [[`recipe-${VERSION}.json`, text], [`base-${VERSION}.pack`, pack], [OTA, ota],
    ['qemu-system-arm.js', parts.js], ['qemu-system-arm.wasm', parts.wasm], ['eboard_iap_64k.bin', parts.bootloader]] as const) served.set(name, data);
  const list = {
    release: 'test', packs: [{ version: VERSION, recipe: pin(text), pack: pin(pack) }], sources: [{ name: 'source.tar', ...pin(bytes(9, 9)) }],
    qemu: { js: pin(parts.js), wasm: pin(parts.wasm), bootloader: pin(parts.bootloader) },
  };
  writeFileSync(join(dir, 'published-packs.json'), JSON.stringify(list));
  source = { list: openSource(dir).list, base: server.url.href, retryAfterMs: [1, 1] };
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

for (const file of [`recipe-${VERSION}.json`, `base-${VERSION}.pack`, 'eboard_iap_64k.bin', OTA]) {
  test(`a download with another hash is refused and not kept: ${file}`, async () => {
    const wrong = served.get(file)!.slice();
    wrong[wrong.length - 1]! ^= 1;
    served.set(file, wrong);
    await expect(start()).rejects.toThrow(/checksum|The official package could not be downloaded.*checksum/s);
    expect(readdirSync(out).filter((f) => f === file || (file === OTA && f.startsWith('ota')) || f.endsWith('.part') || f.startsWith('disk'))).toEqual([]);
    // The package is asked for five times, 15 s in all.
  }, 60_000);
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
  for (const [file, asked] of [[`base-${VERSION}.pack`, `base-${VERSION}.pack`], [`ota-${VERSION}.tgz`, OTA]] as const) {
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
  expect(requests).not.toContain(OTA);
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

test('a damaged list names its file', () => {
  const file = join(dir, 'published-packs.json');
  for (const text of [readFileSync(file, 'utf8').slice(0, 90), '[]', '{"release":"x"}', '']) {
    writeFileSync(file, text);
    expect(() => openSource(dir)).toThrow(`${file} is damaged: `);
  }
});

test('a package that no server has says what to do, without words for a page', async () => {
  served.delete(OTA);
  const failed = await getFiles(source, VERSION, out).then(() => '', (e: Error) => e.message);
  expect(failed).toMatch(/^The official package could not be downloaded\.\n {2}Archive: .+\nIs this computer online\? .*--ota FILE$/);
});

/** Runs the program with a place of its own, as the executable does. */
const program = (at: string, ...args: string[]) => {
  const site = join(dir, 'site');
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, 'index.html'), '');
  const place = { command: 'ad5m-emulator', dir: at, elsewhere: 'XDG_CACHE_HOME=DIR before the command', list: join(dir, 'published-packs.json'), site };
  const code = `const { run } = await import(${JSON.stringify(resolve(import.meta.dir, 'local.ts'))}); process.argv = ['', '', ...${JSON.stringify(args)}]; await run(${JSON.stringify(place)});`;
  return Bun.spawn(['bun', '-e', code], { stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
};
const errorOf = async (p: ReturnType<typeof program>) => [await p.exited, await new Response(p.stderr).text()];

test.skipIf(process.getuid?.() === 0)('a directory that cannot be written is no fault of the network', async () => {
  mkdirSync(out);
  chmodSync(out, 0o500);
  try {
    expect(await errorOf(program(out))).toEqual([1, `Nothing can be written to ${out}: EACCES. XDG_CACHE_HOME=DIR before the command names another place.\n`]);
  } finally {
    chmodSync(out, 0o700);
  }
});

test('--help explains every option and goes to stdout; a missing port number is none', async () => {
  const p = program(out, '--help');
  expect(await errorOf(p)).toEqual([0, '']);
  const text = await new Response(p.stdout).text();
  const [first, ...rest] = text.split('\n');
  for (const option of first!.match(/--[a-z-]+/g)!) expect(rest.some((line) => line.startsWith(`  ${option} `))).toBe(true);
  expect(text).toContain(out);
  expect(await errorOf(program(out, '--port='))).toEqual([2, expect.stringMatching(/^--port: the number is missing\nUsage: /)]);
  const empty = await Promise.all(['ota', 'release', 'printer', 'usb'].map((o) => errorOf(program(out, `--${o}=`))));
  expect(empty).toEqual(['ota', 'release', 'printer', 'usb'].map((o) => [2, expect.stringMatching(new RegExp(`^--${o}: the value is missing\nUsage: `))]));
  expect(await errorOf(program(out, '--port', '1e3'))).toEqual([2, expect.stringMatching(/^--port: 1e3 is no port\n/)]);
  expect(await errorOf(program(out, '--bogus'))).toEqual([2, expect.stringMatching(/^Unknown option '--bogus'\.?\nUsage: /)]);
});

test('a port that is taken while the files come is told like one that was taken before', async () => {
  const other = createServer((s) => s.end());
  const port = await new Promise<number>((done) => other.listen(0, '127.0.0.1', () => done((other.address() as { port: number }).port)));
  await new Promise((done) => other.close(done));
  for (const [file, data] of served) writeFileSync(join(dir, file), data);
  const p = await alone(out, async () => {
    const started = program(out, '--release', dir, '--ota', join(dir, OTA), '--port', String(port));
    // It has looked at the port and waits for the files.
    for await (const _ of started.stdout) break;
    await new Promise<void>((done) => other.listen(port, '127.0.0.1', done));
    return started;
  });
  try {
    expect(await errorOf(p)).toEqual([1, expect.stringContaining(`Port ${port} of 127.0.0.1 is taken by another program.`)]);
  } finally {
    other.close();
  }
}, 60_000);

test('two starts at once can both build the page, and take away what a killed one left', async () => {
  mkdirSync(join(out, 'site-999999999-old'), { recursive: true });
  const code = `const { buildSite } = await import(${JSON.stringify(resolve(import.meta.dir, 'bridge/live.ts'))}); console.log(buildSite(${JSON.stringify(out)}));`;
  const both = [0, 1].map(() => Bun.spawn(['bun', '-e', code], { stdout: 'pipe', stderr: 'pipe', timeout: 170_000 }));
  for (const p of both) {
    expect(await errorOf(p)).toEqual([0, '']);
    expect(existsSync(join((await new Response(p.stdout).text()).trim(), 'index.html'))).toBe(true);
  }
  expect(readdirSync(out)).toHaveLength(2);
}, 180_000);

test('the trial of a release that is not published takes its packs and those of earlier ones from the same place', () => {
  const list = JSON.parse(readFileSync(resolve(import.meta.dir, '../web/src/disk/published-packs.json'), 'utf8')) as PublishedPacks;
  const path = join(dir, 'list.json');
  writeFileSync(path, JSON.stringify({ ...list, release: 'v9.0.0' }));
  const at = openSource(undefined, path, 'http://127.0.0.1:1/download/');
  const older = others(at, at.list.packs[0]!, out).map((o) => o.source.base);
  expect(list.earlier!.length).toBeGreaterThan(0);
  expect(at.base).toBe('http://127.0.0.1:1/download/v9.0.0/');
  // A release can have the packs of the one before it. Then they come from the present one.
  const own = list.earlier!.find((r) => r.packs.every((p) => list.packs.every((q) => q.pack.sha256 !== p.pack.sha256)));
  expect(older).toContain(`http://127.0.0.1:1/download/${own!.release}/`);
  expect(older.filter((base) => !base.startsWith('http://127.0.0.1:1/'))).toEqual([]);
  expect(openSource(undefined, path).base).toBe('https://github.com/maci0/ad5m-emulator/releases/download/v9.0.0/');
});

test('a release directory is read without a server', async () => {
  for (const [file, data] of served) writeFileSync(join(dir, file), data);
  await getFiles(openSource(dir), VERSION, out, join(dir, OTA));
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
    const text = await (await at(paths.find((p) => p.endsWith('recipe.json'))!)).text();
    const recipe = JSON.parse(text) as DiskRecipe;
    expect(recipe.ota.sources.map((s) => [s.kind, s.url])).toEqual([['local', 'ota/5.2.0.tgz']]);
    const part = await at('ota/5.2.0.tgz', 'bytes=4096-4099');
    expect([part.status, part.headers.get('content-range'), part.headers.get('cross-origin-embedder-policy')]).toEqual([206, `bytes 4096-4099/${ota.length}`, 'require-corp']);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(ota.slice(4096, 4100));
    expect((await at('ota/5.2.0.tgz', `bytes=${ota.length}-${ota.length + 9}`)).status).toBe(416);
    expect((await at(paths.find((p) => p.endsWith('.wasm'))!)).headers.get('content-type')).toContain('application/wasm');
    expect((await at('ota/other')).status).toBe(404);
    const script = await (await at('local.js')).text();
    const told = JSON.parse(script.slice(script.indexOf('{'), script.lastIndexOf('}') + 1)) as { list: unknown; machine: string; installers: Record<string, string> };
    const served = { size: text.length, sha256: createHash('sha256').update(text).digest('hex') };
    expect(told.list).toEqual({ ...source.list, packs: source.list.packs.map((p) => ({ ...p, served })), earlier: [] });
    expect(paths).toContain(`${told.machine}qemu-system-arm.wasm`);
    expect(Object.keys(told.installers)).toEqual(INSTALLERS.map((i) => i.name).filter((name) => !name.includes('5.1.9')));
    for (const path of Object.values(told.installers)) expect(paths).toContain(path);
  } finally {
    await page.stop(true);
  }
});

describe('Forge-X for a stick of the page', () => {
  const data = bytes(300_000, 11);
  /** Sends the first half, waits for `go`, then the rest or an end that is too early. */
  const github = (go: Promise<void>, whole = true) => {
    let asked = 0;
    const s = Bun.serve({
      hostname: '127.0.0.1', port: 0, idleTimeout: 0,
      fetch() {
        asked++;
        return new Response(new ReadableStream({
          async start(to) {
            to.enqueue(data.slice(0, 150_000));
            await go;
            if (whole) to.enqueue(data.slice(150_000));
            to.close();
          },
        }));
      },
    });
    return { url: s.url.href, asked: () => asked, stop: () => s.stop(true) };
  };
  const serve = (file: ReturnType<typeof forgeX>) => {
    const site = join(dir, 'site');
    mkdirSync(site, { recursive: true });
    writeFileSync(join(site, 'index.html'), 'page');
    return servePage(site, 0, new Map([['f', file]]));
  };
  const quiet = () => [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})] as const;

  test('two pages get the bytes as they come, from one download, and the file is kept', async () => {
    const go = Promise.withResolvers<void>();
    const from = github(go.promise);
    const said = quiet();
    const page = serve(forgeX(out, pin(data), from.url));
    try {
      const both = await Promise.all([0, 1].map(async () => {
        const reader = (await fetch(`http://127.0.0.1:${page.port}/f`)).body!.getReader();
        return { reader, first: (await reader.read()).value! };
      }));
      // Something is there while the other half has not been sent.
      for (const { first } of both) expect(first.length).toBeGreaterThan(0);
      go.resolve();
      for (const { reader, first } of both) {
        const parts = [first];
        for (let r = await reader.read(); !r.done; r = await reader.read()) parts.push(r.value);
        expect(sha(Buffer.concat(parts))).toBe(sha(data));
      }
      expect(from.asked()).toBe(1);
      // The file is kept a moment after the last byte.
      while (!existsSync(join(out, 'Adventurer5MPro-ForgeX-1.4.2.tgz'))) await Bun.sleep(10);
      expect(readdirSync(out)).toEqual(['Adventurer5MPro-ForgeX-1.4.2.tgz']);
      expect(sha(await (await fetch(`http://127.0.0.1:${page.port}/f`)).bytes())).toBe(sha(data));
      expect(from.asked()).toBe(1);
    } finally {
      for (const one of said) one.mockRestore();
      await page.stop(true);
      await from.stop();
    }
  });

  test('the page has the end with the last byte, not only when the file is checked and kept', async () => {
    const held = Promise.withResolvers<void>();
    const from = Bun.serve({
      hostname: '127.0.0.1', port: 0, idleTimeout: 0,
      fetch: () => new Response(new ReadableStream({
        async start(to) {
          to.enqueue(data);
          await held.promise;
          to.close();
        },
      })),
    });
    const said = quiet();
    const page = serve(forgeX(out, pin(data), from.url.href));
    try {
      const got = await fetch(`http://127.0.0.1:${page.port}/f`, { signal: AbortSignal.timeout(20_000) }).then((r) => r.bytes());
      expect(sha(got)).toBe(sha(data));
      expect(readdirSync(out)).toEqual([]);
    } finally {
      held.resolve();
      while (!existsSync(join(out, 'Adventurer5MPro-ForgeX-1.4.2.tgz'))) await Bun.sleep(10);
      for (const one of said) one.mockRestore();
      await page.stop(true);
      await from.stop();
    }
  }, 60_000);

  test('two programs at once keep one file, from one download', async () => {
    const from = github(Promise.resolve());
    const code = `const { forgeX } = await import(${JSON.stringify(resolve(import.meta.dir, 'local.ts'))}); const f = await forgeX(${JSON.stringify(out)}, ${JSON.stringify(pin(data))}, ${JSON.stringify(from.url)})(); console.error((await new Response(f).bytes()).length);`;
    try {
      const both = [0, 1].map(() => Bun.spawn(['bun', '-e', code], { stdout: 'pipe', stderr: 'pipe', timeout: 60_000 }));
      for (const p of both) expect(await errorOf(p)).toEqual([0, expect.stringMatching(new RegExp(`^${data.length}\n$`))]);
      expect(from.asked()).toBe(1);
      expect(readdirSync(out)).toEqual(['Adventurer5MPro-ForgeX-1.4.2.tgz']);
    } finally {
      await from.stop();
    }
  }, 60_000);

  test('a download that is cut off is short for the page too, is told in one line, and the next one is new', async () => {
    const [cut, good] = [github(Promise.resolve(), false), github(Promise.resolve())];
    const said = quiet();
    let url = cut.url;
    const file = () => forgeX(out, pin(data), url);
    const page = serve(() => file()());
    try {
      expect((await (await fetch(`http://127.0.0.1:${page.port}/f`)).bytes()).length).toBe(150_000);
      // One line, without a trace.
      expect(said[1].mock.calls.flat()).toEqual([`${cut.url}: 150000 bytes, expected 300000`]);
      expect(readdirSync(out)).toEqual([]);
      url = good.url;
      expect(sha(await (await fetch(`http://127.0.0.1:${page.port}/f`)).bytes())).toBe(sha(data));
    } finally {
      for (const one of said) one.mockRestore();
      await page.stop(true);
      await Promise.all([cut.stop(), good.stop()]);
    }
  });
});

test('a file that has to be downloaded first may take longer than 10 s', async () => {
  const site = join(dir, 'site');
  mkdirSync(site);
  writeFileSync(join(site, 'index.html'), 'page');
  const page = servePage(site, 0, new Map([['f', () => Bun.sleep(14_000).then(() => new Blob(['late']))]]), 60_000);
  try {
    expect(await (await fetch(`http://127.0.0.1:${page.port}/f`)).text()).toBe('late');
  } finally {
    await page.stop(true);
  }
}, 60_000);

describe('a printer of an earlier release whose pack comes slowly', () => {
  /** The page asks for the pack of a second release; `answer` is what that release does. */
  const ask = async (answer: () => Promise<Response>) => {
    const { files, machine } = await start();
    const slow = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch: answer });
    const old = served.get(`base-${VERSION}.pack`)!;
    const pack = { ...files.pack, recipe: { size: 1, sha256: 'f'.repeat(64) } };
    const list = { ...source.list, release: 'old', packs: [pack] };
    const older = { from: { source: { list, base: slow.url.href, retryAfterMs: [] }, pack, dir: join(out, 'old') }, recipe: files.recipe };
    // Its recipe is here from the start of the program.
    mkdirSync(older.from.dir, { recursive: true });
    const text = served.get(`recipe-${VERSION}.json`)!;
    writeFileSync(join(older.from.dir, `recipe-${VERSION}.json`), text);
    pack.recipe = pin(Buffer.concat([text, Buffer.from('\n')]));
    writeFileSync(join(older.from.dir, `recipe-${VERSION}.json`), Buffer.concat([text, Buffer.from('\n')]));
    const site = join(dir, 'site');
    mkdirSync(site, { recursive: true });
    writeFileSync(join(site, 'index.html'), 'page');
    const more = siteFiles(files, machine, source.list, [older]);
    const page = servePage(site, 0, more, 100);
    const path = [...more.keys()].filter((p) => p.endsWith('base.pack'))[1]!;
    const said: string[] = [];
    const limits = { silentMs: 400, behindOthersMs: 400, retryAfterMs: [10, 10, 10, 10], onTrouble: (t: string | null) => void (t && said.push(t)) };
    try {
      const got = await fetchBytes(`http://127.0.0.1:${page.port}/${path}`, { ...limits, range: { offset: 0, length: old.length } }).then((d) => sha(new Uint8Array(d)), (e: Error) => e.message);
      return { got, said, old: sha(old) };
    } finally {
      await page.stop(true);
      await slow.stop(true);
    }
  };

  test('the page waits for it, though that takes longer than all its tries', async () => {
    let asked = 0;
    const { got, said, old } = await ask(async () => {
      asked++;
      await Bun.sleep(4000);
      return new Response(served.get(`base-${VERSION}.pack`)!.slice());
    });
    expect(got).toBe(old);
    expect(asked).toBe(1);
    expect(new Set(said)).toEqual(new Set(['base.pack is still being downloaded by the program on this computer. Its terminal says what it does.']));
  });

  test('a download that fails later ends the wait, and the terminal says why, once each time', async () => {
    const told = spyOn(console, 'error').mockImplementation(() => {});
    try {
      let asked = 0;
      const { got } = await ask(async () => {
        asked++;
        await Bun.sleep(300);
        return new Response(null, { status: 500 });
      });
      expect(got).toContain('it is not here yet, and the terminal says why it could not be downloaded, 5 times in a row');
      expect(told.mock.calls).toHaveLength(asked);
      expect(String(told.mock.calls[0]![0])).toContain('HTTP 500');
    } finally {
      told.mockRestore();
    }
  });
});

describe('the port of the browser way', () => {
  const told = (port: number) => needPort(port).then(() => '', (e: Error) => e.message);

  test('a free one is taken, and 0 is any', async () => {
    const { port } = server;
    await server.stop(true);
    expect(await told(port!)).toBe('');
    expect(await told(0)).toBe('');
  });

  test('a taken one is refused with its number, the reason and the way out', async () => {
    const text = await told(server.port!);
    expect(text).toContain(`Port ${server.port} of 127.0.0.1 is taken by another program.`);
    expect(text).toContain('--port N');
    expect(text).toContain('The browser keeps your printers per port');
    // A program that takes the connection and says nothing.
    const mute = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    try {
      expect(await told(mute.port)).toContain('is taken by another program');
    } finally {
      mute.stop(true);
    }
  }, 60_000);

  test('our own page is named, also if it answers late', async () => {
    const page = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Bun.sleep(1500).then(() => new Response('globalThis.AD5M_LOCAL = {};')) });
    try {
      expect(await told(page.port!)).toContain('The page already runs at ');
    } finally {
      await page.stop(true);
    }
  });

  test('our own page is named, with its address', async () => {
    const { files } = await start();
    const site = join(dir, 'site');
    mkdirSync(site);
    writeFileSync(join(site, 'index.html'), 'page');
    const page = servePage(site, 0, siteFiles(files, {}, source.list));
    try {
      const text = await told(page.port!);
      expect(text).toContain(`The page already runs at http://127.0.0.1:${page.port}/.`);
      expect(text).toContain('--port N');
    } finally {
      await page.stop(true);
    }
  });

  test('is fixed without --port, and a taken one stops the start before any download', async () => {
    const holder = createServer((s) => s.end());
    const failed = await new Promise<NodeJS.ErrnoException | null>((done) => {
      holder.once('error', done);
      holder.listen(BROWSER_PORT, '127.0.0.1', () => done(null));
    });
    // If another program has the port already, that serves as well.
    if (failed && failed.code !== 'EADDRINUSE') throw failed;
    try {
      const p = Bun.spawn(['bun', join(import.meta.dir, 'local.ts'), '--browser'], { stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
      expect(await p.exited).toBe(1);
      expect(await new Response(p.stderr).text()).toContain(String(BROWSER_PORT));
      expect(await new Response(p.stdout).text()).toBe('');
    } finally {
      holder.close();
    }
  }, 60_000);

  test('an option of the native machine is named when the page cannot have it', async () => {
    const says = async (...args: string[]) => {
      const p = Bun.spawn(['bun', join(import.meta.dir, 'local.ts'), '--browser', ...args], { stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
      expect(await p.exited).toBe(1);
      return new Response(p.stderr).text();
    };
    const [net, usb, reset] = await Promise.all([says('--net'), says('--usb', '/a.gcode'), says('--reset', '--port', '1')]);
    expect(net.trim()).toBe('--net is for the native machine, without --browser.');
    expect(usb).toContain('--usb is for the native machine, without --browser. On the page the stick is under "Controls".');
    expect(reset).toContain('--reset is for the native machine');
  }, 60_000);

  test('a wrong --usb, --ota or --port of the native way is told before any work', async () => {
    const says = async (...args: string[]) => {
      const p = Bun.spawn(['bun', join(import.meta.dir, 'local.ts'), ...args], { stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
      expect(await p.exited).toBe(1);
      expect(await new Response(p.stdout).text()).toBe('');
      return new Response(p.stderr).text();
    };
    expect(await says('--usb', join(dir, 'none'))).toBe(`--usb: ${join(dir, 'none')} not found\n`);
    const odd = join(dir, 'odd.img');
    writeFileSync(odd, 'x');
    expect(await says('--usb', odd)).toContain('is not a raw image');
    expect(await says('--ota', join(dir, 'none'))).toBe(`--ota: ${join(dir, 'none')} not found\n`);
    const taken = await says('--port', String(server.port));
    expect(taken).toContain(`Port ${server.port} of 127.0.0.1 is taken.`);
    expect(taken).not.toContain('The browser keeps');
  });
});

test('two starts at once get their files one after another', async () => {
  const order: string[] = [];
  const work = (name: string) => () => {
    order.push(`${name} begins`);
    return Bun.sleep(50).then(() => void order.push(`${name} ends`));
  };
  const said = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await Promise.all([alone(dir, work('a')), alone(dir, work('b'))]);
    expect(said).toHaveBeenCalledTimes(1);
  } finally {
    said.mockRestore();
  }
  expect([order[0]!.slice(2), order[1]!.slice(2), order[0]![0] === order[1]![0]]).toEqual(['begins', 'ends', true]);
  // Also after a failure.
  await expect(alone(dir, () => Promise.reject(new Error('broken')))).rejects.toThrow('broken');
  await alone(dir, () => Promise.resolve());
});

test('a new release strands no kept printer: the one used last goes on, a new one is asked for, a reset deletes one', async () => {
  const { files } = await start();
  const { pack } = files;
  const now = keptDisk(out, pack);
  const older = keptDisk(out, { ...pack, recipe: { size: 1, sha256: 'f'.repeat(64) } });
  const other = keptDisk(out, { ...pack, version: '5.1.9' });
  expect(new Set([now, older, other]).size).toBe(3);
  expect(choosePrinter(out, pack, {})).toBe(now);
  for (const f of [older, other]) writeFileSync(f, 'x'.repeat(5000));
  utimesSync(older, 1000, 1000);
  await start();
  expect(choosePrinter(out, pack, {})).toBe(older);
  expect(choosePrinter(out, pack, { anew: true })).toBe(now);
  writeFileSync(now, 'x'.repeat(5000));
  expect(keptDisks(out, VERSION)).toEqual([now, older]);
  expect(choosePrinter(out, pack, {})).toBe(now);
  expect(choosePrinter(out, pack, { printer: 'f'.repeat(12) })).toBe(older);
  expect(() => choosePrinter(out, pack, { printer: 'e'.repeat(12) })).toThrow(`There is ${pack.recipe.sha256.slice(0, 12)} and ffffffffffff.`);
  expect(() => choosePrinter(out, pack, { anew: true })).toThrow('is kept already');
  // The one used last may not be the one that is meant.
  expect(() => choosePrinter(out, pack, { reset: true })).toThrow(/Name the one to delete:\n  --printer \w{12} --reset .*\n  --printer f{12} --reset/);
  expect(choosePrinter(out, pack, { printer: 'f'.repeat(12), reset: true })).toBe(older);
  const said: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((text: string) => void said.push(text));
  const text = describeFile(older);
  try {
    writeFileSync(madeWith(older), '{"emmc":"hs200"}\n');
    reset(older, VERSION);
    expect(existsSync(madeWith(older))).toBe(false);
    reset(older, VERSION);
  } finally {
    log.mockRestore();
  }
  expect(text).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d, \d+ kB$/);
  expect(said).toEqual([`Deleting the kept disk of firmware ${VERSION} from ${text}: ${older}`, `Firmware ${VERSION} has no kept disk.`]);
  expect([now, older, other].map((f) => existsSync(f))).toEqual([true, false, true]);
});

test('what a kept disk can take is read from its own recipe, not from that of the present release', async () => {
  const { files } = await start();
  const old = { ...files.pack, recipe: { size: 1, sha256: 'f'.repeat(64) } };
  const error = spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await recipeOf(keptDisk(out, files.pack), files, [])).toBe(files.recipe);
    expect(await recipeOf(keptDisk(out, old), files, [])).toBeNull();
    // The same files under the name of another release.
    const from = { source, pack: files.pack, dir: join(out, 'before') };
    expect(await recipeOf(keptDisk(out, files.pack), { ...files, pack: old }, [from])).toEqual(files.recipe);
  } finally {
    error.mockRestore();
  }
});

test('the page of the browser way has the packs and emulators of earlier releases for printers that are kept there', async () => {
  const { files } = await start();
  const site = join(dir, 'site');
  mkdirSync(site);
  writeFileSync(join(site, 'index.html'), 'page');
  const { earlier: _, ...before } = source.list;
  const pack = { ...files.pack, recipe: { size: 1, sha256: 'f'.repeat(64) } };
  const list = { ...source.list, release: 'next', packs: [pack], earlier: [{ ...before, release: 'before' }] };
  const all = others({ ...source, list }, pack, out);
  expect(all.map((o) => [o.source.list.release, o.pack.version, o.dir])).toEqual([['before', VERSION, join(out, 'before')]]);
  // Only the address of the release differs from what others() says.
  const older = all.map((from) => ({ from: { ...from, source: { ...from.source, base: source.base } }, recipe: files.recipe }));
  const page = servePage(site, 0, siteFiles({ ...files, pack }, {}, list, older));
  try {
    const at = (path: string) => fetch(`http://127.0.0.1:${page.port}/${path}`);
    const script = await (await at('local.js')).text();
    const told = JSON.parse(script.slice(script.indexOf('{'), script.lastIndexOf('}') + 1)) as { list: PublishedPacks };
    const known = knownPacks(told.list);
    expect(known.map((p) => [p.release, p.offered, p.old])).toEqual([['next', true, false], ['before', false, true]]);
    const text = await (await at(known[1]!.recipeUrl)).text();
    expect(known[1]!.recipe).toEqual({ size: text.length, sha256: sha(Buffer.from(text)) });
    // The same bytes as when that release was the present one, since they name the disk.
    expect(text).toBe(await (siteFiles(files, {}, source.list).get(known[1]!.recipeUrl) as Blob).text());
    expect(existsSync(join(out, 'before'))).toBe(false);
    const got = await at(known[1]!.recipeUrl.replace('recipe.json', 'base.pack'));
    expect(sha(new Uint8Array(await got.arrayBuffer()))).toBe(files.pack.pack.sha256);
  } finally {
    await page.stop(true);
  }
  // web/src/fetch-bytes.ts knows by this status that the file has to be downloaded first.
  const told = spyOn(console, 'error').mockImplementation(() => {});
  const offline = servePage(site, 0, new Map([['base.pack', () => Promise.reject(new Error('offline'))]]));
  try {
    expect((await fetch(`http://127.0.0.1:${offline.port}/base.pack`)).status).toBe(502);
    expect(told).toHaveBeenCalledWith('offline');
  } finally {
    await offline.stop(true);
    told.mockRestore();
  }
});

test('the page of the browser way has the emulator of a release whose packs are those of the present one', async () => {
  const { files, machine } = await start();
  const { earlier: _, ...before } = source.list;
  const [from, to] = [before.qemu!, { ...before.qemu!, wasm: { size: 1, sha256: 'e'.repeat(64) } }].map((q) => machineIn(machineDir(q))!) as [string, string];
  const list: PublishedPacks = { ...before, release: 'next', qemu: { ...before.qemu!, wasm: { size: 1, sha256: 'e'.repeat(64) } }, earlier: [{ ...before, release: 'before' }], successors: [{ from, to }] };
  const now = { ...source, list };
  expect(others(now, files.pack, out)).toEqual([]);
  const all = olderEmulators(now, out);
  expect(all.map((o) => [o.source.list.release, o.source.base, o.dir])).toEqual([['before', `${now.releases ?? 'https://github.com/maci0/ad5m-emulator/releases/download/'}before/`, join(out, 'before')]]);
  const here = all.map((o) => ({ ...o, source: { ...o.source, base: source.base } }));
  const more = siteFiles(files, machine, list, [], null, here);
  const script = await (more.get('local.js') as Blob).text();
  const told = (JSON.parse(script.slice(script.indexOf('{'), script.lastIndexOf('}') + 1)) as { list: PublishedPacks }).list;
  expect(told.earlier!.map((r) => [r.release, r.packs.length, r.qemu])).toEqual([['before', 0, before.qemu]]);
  expect(await successorOf(`machine-${from}/`, told)).toBe(`machine-${to}/`);
  // Loaded only when the page asks.
  expect(existsSync(join(out, 'before'))).toBe(false);
  const wasm = await (more.get(`machine-${from}/qemu-system-arm.wasm`) as () => Promise<Blob>)();
  expect(sha(new Uint8Array(await wasm.arrayBuffer()))).toBe(before.qemu!.wasm.sha256);
});

test('warns when the kept disk brings other controller firmware, or none that can be read', async () => {
  const loaded = { mainboard: bytes(100, 1), eboard: bytes(100, 2) };
  const say = (kept: Partial<typeof loaded>) => controllerWarning(loaded, async () => ({ mainboard: bytes(100, 1), eboard: bytes(100, 2), ...kept }));
  expect(await say({})).toBeNull();
  expect(await say({ eboard: bytes(100, 3) })).toContain('other firmware for the eboard than');
  expect(await say({ mainboard: bytes(99, 1), eboard: bytes(100, 3) })).toContain('other firmware for the mainboard and the eboard than');
  expect(await controllerWarning(loaded, async () => { throw new Error('no ext4'); })).toContain('could not be read (no ext4)');
});

test('a second start with the same kept disk is refused, another version or directory is not', async () => {
  const first = await hold(out, VERSION);
  // From another process, as for the user. It ends without releasing.
  const code = (at: string, version: string) => `const { hold } = await import(${JSON.stringify(resolve(import.meta.dir, 'local.ts'))}); try { await hold(${JSON.stringify(at)}, '${version}'); console.log('has it'); process.exit(0); } catch (e) { console.log(e.message); }`;
  const second = (at = out, version = VERSION) => Bun.spawnSync(['bun', '-e', code(at, version)], { timeout: 60_000 }).stdout.toString();
  expect(second()).toContain(`Firmware ${VERSION} runs already with the kept disk in ${out}. End that one first, or add --fresh`);
  expect(second(out, '5.1.9')).toBe('has it\n');
  expect(second(join(dir, 'other'))).toBe('has it\n');
  first.release();
  expect(second()).toBe('has it\n');
  expect(second()).toBe('has it\n');
});

// EXECUTABLE=build/ad5m-emulator runs these on the file of scripts/build-local.sh.
const EXECUTABLE = process.env['EXECUTABLE'];

describe.skipIf(!EXECUTABLE)('the executable', () => {
  const release = () => join(dir, 'release');
  const exe = (...args: string[]) => Bun.spawn([resolve(EXECUTABLE!), '--browser', '--no-update-check', '--ota', join(release(), OTA), '--release', release(), '--port', '0', ...args], {
    env: { HOME: dir }, cwd: dir, stdout: 'pipe', stderr: 'pipe', timeout: 60_000,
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

  test('tells its version, and its options for the native way and the update', async () => {
    const says = (...args: string[]) => Bun.spawnSync([resolve(EXECUTABLE!), ...args], { env: { HOME: dir }, timeout: 60_000 }).stdout.toString();
    expect(says('--version')).toBe(`ad5m-emulator ${version}\n`);
    expect(says('--help')).toMatch(/^ {2}--net[^]*^ {2}--licences[^]*^ {2}update --rollback/m);
    expect(says('--licences')).toMatch(/Licences of ad5m-emulator, the executable[^]*Licences of the files that ad5m-emulator downloads/);
  });

  test('says why the native QEMU cannot be had, and offers the browser', async () => {
    // Another file than the program knows.
    for (const file of ['qemu-system-arm', 'qemu-img']) writeFileSync(join(release(), nativeAsset(file, systemName())), 'x');
    const p = Bun.spawn([resolve(EXECUTABLE!), '--no-update-check', '--release', release(), '--ota', join(release(), OTA)], { env: { HOME: dir, PATH: process.env['PATH']! }, cwd: dir, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stderr).text()).toMatch(/qemu-system-arm-\S+: 1 bytes, expected \d+\nThe printer can run in your browser instead, slower: ad5m-emulator --browser\n$/);
  });

  test('a double click opens a terminal, a start by a script does not', async () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'xdg-terminal-exec'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$HOME/opened.part"; mv "$HOME/opened.part" "$HOME/opened"\n`, { mode: 0o755 });
    // Without flock on the PATH the program ends by itself.
    for (const tool of ['sh', 'mv']) symlinkSync(Bun.which(tool)!, join(bin, tool));
    const opened = join(dir, 'opened');
    const click = (...args: string[]) => Bun.spawn([resolve(EXECUTABLE!), ...args], { env: { HOME: dir, PATH: bin, DISPLAY: ':99', AD5M_NO_UPDATE_CHECK: '1' }, cwd: dir, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: true, timeout: 60_000 }).exited;
    expect(await click('--port', '0')).toBe(1);
    expect(existsSync(opened)).toBe(false);
    expect(await click()).toBe(0);
    for (const end = Date.now() + 10_000; !existsSync(opened) && Date.now() < end;) await Bun.sleep(20);
    expect(readFileSync(opened, 'utf8').trimEnd().split('\n').at(-1)).toBe(resolve(EXECUTABLE!));
  });

  test('names flock before any work if the native way misses it', async () => {
    const p = Bun.spawn([resolve(EXECUTABLE!), '--no-update-check'], { env: { HOME: dir, PATH: dir }, cwd: dir, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stdout).text()).toBe('');
    expect(await new Response(p.stderr).text()).toStartWith('The program flock is missing; it comes with util-linux.');
  });

  test('is the bridge of its native machine too', async () => {
    const p = Bun.spawn([resolve(EXECUTABLE!), '--bridge', '--port', '0'], { env: {}, cwd: dir, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
    expect(await p.exited).toBe(1);
    expect(await new Response(p.stderr).text()).toContain('Missing required --twin PATH');
  });

  test('starts again from the files it kept', async () => {
    const first = exe();
    await address(first);
    first.kill('SIGINT');
    await first.exited;
    for (const file of served.keys()) if (file !== OTA) rmSync(join(release(), file));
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
    await says(1, /Port \d+ of 127\.0\.0\.1 is taken by another program/, '--port', String(server.port));
    await says(2, /^Usage: ad5m-emulator/m, '--other');
    await says(1, /It has 5\.2\.0/, '1.0.0');
    expect(existsSync(kept())).toBe(false);
    damage(join(release(), `base-${VERSION}.pack`), 100);
    await says(1, /base-5\.2\.0\.pack.*SHA-256/);
    expect(readdirSync(kept())).toEqual([`recipe-${VERSION}.json`]);
  });
});
