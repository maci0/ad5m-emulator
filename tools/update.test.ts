// update.ts against a server that answers like GitHub, with small programs.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { check, CHECK_EVERY_MS, compare, type Program, rollback, swapRunning, update, UpdateCheck } from './update.ts';

setDefaultTimeout(60_000);
const ASSET = 'ad5m-emulator-linux-x64';
const sha = (d: string) => new Bun.CryptoHasher('sha256').update(d).digest('hex');
const programOf = (version: string) => `#!/bin/sh\n[ "$1" = --version ] && echo "ad5m-emulator ${version}"\n${'# filler\n'.repeat(2000)}`;

let dir: string;
let program: Program;
let server: ReturnType<typeof Bun.serve>;
let asked: { path: string; headers: Headers }[];
let tag: string;
let files: Map<string, () => Response>;
let lead: (() => Response) | null;
let said: string[];
let log: ReturnType<typeof spyOn<Console, 'log'>>;

const publish = (version: string, text = programOf(version), sum = sha(text)) => {
  tag = `v${version}`;
  files.set(`/r/download/v${version}/SHA256SUMS`, () => new Response(`${sha('x')}  ad5m-emulator-other\n${sum}  ${ASSET}\n`));
  files.set(`/r/download/v${version}/${ASSET}`, () => new Response(text));
};
const here = () => Bun.spawnSync([program.path, '--version']).stdout.toString().trim().split(' ')[1];
const beside = () => readdirSync(join(dir, 'bin with ü')).sort();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-update-'));
  mkdirSync(join(dir, 'bin with ü'));
  asked = [];
  files = new Map();
  lead = null;
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => {
    const { pathname, origin } = new URL(req.url);
    asked.push({ path: pathname, headers: req.headers });
    if (pathname === '/r/latest') return lead?.() ?? new Response(null, { status: 302, headers: { Location: `${origin}/r/tag/${tag}`.replace('/r/tag', '/r/releases/tag') } });
    return files.get(pathname)?.() ?? new Response('no', { status: 404 });
  } });
  program = { command: 'ad5m-emulator', version: '1.0.0', path: join(dir, 'bin with ü', 'ad5m-emulator'), asset: ASSET, releases: `http://127.0.0.1:${server.port}/r`, retryAfterMs: [1, 1] };
  writeFileSync(program.path, programOf('1.0.0'), { mode: 0o755 });
  said = [];
  log = spyOn(console, 'log').mockImplementation((text: string) => void said.push(text));
});
afterEach(async () => {
  log.mockRestore();
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test('versions are compared by their numbers', () => {
  expect(['1.10.0', '1.9.9', '2.0.0', '1.9.10'].sort(compare)).toEqual(['1.9.9', '1.9.10', '1.10.0', '2.0.0']);
});

test('a newer one takes the place, the old one stays beside it, and a rollback goes both ways', async () => {
  publish('1.1.0');
  await update(program);
  expect([here(), beside()]).toEqual(['1.1.0', ['ad5m-emulator', 'ad5m-emulator.previous']]);
  expect(said.at(-1)).toStartWith('Updated from 1.0.0 to 1.1.0: ');
  await rollback(program);
  expect([here(), beside()]).toEqual(['1.0.0', ['ad5m-emulator', 'ad5m-emulator.previous']]);
  await rollback(program);
  expect(here()).toBe('1.1.0');
  // Nothing of the user or the computer.
  for (const { headers } of asked) if (headers.get('user-agent') !== null) expect(headers.get('user-agent')).toMatch(/^(ad5m-emulator|Bun\/[\d.]+)$/);
});

test('through a link the file itself is replaced', async () => {
  publish('1.1.0');
  const link = join(dir, 'link');
  symlinkSync(program.path, link);
  await update({ ...program, path: link });
  expect(here()).toBe('1.1.0');
  expect(existsSync(`${link}.previous`)).toBe(false);
});

test('the same and an older version change nothing, and --check only tells', async () => {
  for (const version of ['1.0.0', '0.9.0']) {
    publish(version);
    await update(program);
    expect(said.at(-1)).toBe(`ad5m-emulator 1.0.0 is up to date. The latest version is ${version}.`);
  }
  publish('1.1.0');
  await check(program);
  expect(said.at(-1)).toBe('ad5m-emulator 1.1.0 is out, this is 1.0.0. Install it: ad5m-emulator update');
  expect([here(), beside()]).toEqual(['1.0.0', ['ad5m-emulator']]);
});

/** The old program is whole, and nothing is left beside it. */
async function refuses(words: string | RegExp, work = () => update(program)): Promise<void> {
  await expect(work()).rejects.toThrow(words);
  expect([here(), beside()]).toEqual(['1.0.0', ['ad5m-emulator']]);
}

test('a wrong checksum, a cut download, a missing file and a program that does not run', async () => {
  publish('1.1.0', programOf('1.1.0'), sha('other'));
  await refuses('checksum');
  publish('1.1.0');
  files.set(`/r/download/v1.1.0/${ASSET}`, () => new Response(programOf('1.1.0').slice(0, 5000)));
  await refuses('checksum');
  files.delete(`/r/download/v1.1.0/${ASSET}`);
  await refuses('HTTP 404');
  files.set('/r/download/v1.1.0/SHA256SUMS', () => new Response(`${sha('x')}  ad5m-emulator-other\n`));
  await refuses('Version 1.1.0 has no program for this system yet.');
  publish('1.1.0', '#!/bin/sh\nexit 1\n');
  await refuses('Version 1.1.0 does not run on this computer.');
  publish('1.1.0', programOf('1.0.5'));
  await refuses('Version 1.1.0 does not run on this computer.');
});

test('without network, with a rate limit, and with a latest release that is no version', async () => {
  for (const status of [429, 403]) {
    lead = () => new Response(null, { status });
    await refuses(`takes no more questions from this address for now (HTTP ${status})`);
  }
  for (const odd of ['machine-4', 'v1.1', 'v1.1.0\u001b[31m', 'v1.1.0/../x']) {
    lead = () => new Response(null, { status: 302, headers: { Location: `/r/releases/tag/${encodeURI(odd)}` } });
    const failed = await update(program).then(() => '', (e: Error) => e.message);
    expect(failed).toBe('127.0.0.1 names no version of ad5m-emulator (HTTP 302).');
  }
  await server.stop(true);
  await refuses('could not be reached. Is this computer online?');
});

test('a rollback without an earlier version', () => refuses('There is no earlier version beside', () => rollback(program)));

test.skipIf(process.getuid?.() === 0)('a directory that cannot be written is told before the download', async () => {
  publish('1.1.0');
  chmodSync(join(dir, 'bin with ü'), 0o500);
  try {
    await refuses(/Nothing can be written to .*: EACCES/);
  } finally {
    chmodSync(join(dir, 'bin with ü'), 0o700);
  }
  expect(asked.map((a) => a.path)).toEqual(['/r/latest']);
});

test('two at once: one works, the other says so', async () => {
  publish('1.1.0');
  let go = () => {};
  const held = new Promise<void>((done) => { go = done; });
  const text = programOf('1.1.0');
  files.set(`/r/download/v1.1.0/${ASSET}`, () => new Response(new ReadableStream({ async start(c) { await held; c.enqueue(new TextEncoder().encode(text)); c.close(); } })));
  const first = update(program);
  while (!asked.some((a) => a.path.endsWith(ASSET))) await Bun.sleep(5);
  await expect(update(program)).rejects.toThrow('Another update is running.');
  go();
  await first;
  expect([here(), beside()]).toEqual(['1.1.0', ['ad5m-emulator', 'ad5m-emulator.previous']]);
  // A process of the old version, which still runs.
  await update(program);
  expect(said.at(-1)).toStartWith('ad5m-emulator 1.1.0 is installed already.');
});

test.skipIf(!Bun.which('unshare') || !Bun.spawnSync(['unshare', '-rm', 'mount', '-t', 'tmpfs', 'x', '/mnt']).success)('a full disk leaves the old program', async () => {
  publish('1.1.0', `${programOf('1.1.0')}${'#'.repeat(200_000)}\n`);
  const code = `const { update } = await import(${JSON.stringify(resolve(import.meta.dir, 'update.ts'))}); await update(${JSON.stringify({ ...program, path: '/mnt/ad5m-emulator' })}).catch((e) => console.log(e.message));`;
  const p = Bun.spawn(['unshare', '-rm', 'sh', '-c', 'mount -t tmpfs -o size=100k x /mnt && cp "$1" /mnt/ && bun -e "$2" && ls /mnt && /mnt/ad5m-emulator --version', 'sh', program.path, code], { stdout: 'pipe', stderr: 'pipe', timeout: 50_000 });
  expect(await new Response(p.stdout).text()).toEndWith('\n/mnt needs 219 kB of free disk space.\nad5m-emulator\nad5m-emulator 1.0.0\n');
});

test('the look in the background tells once, keeps the answer for 6 hours, and is silent without network', async () => {
  publish('1.1.0');
  const told: string[] = [];
  const store = join(dir, 'data');
  const look = new UpdateCheck(program, store, (text) => void told.push(text));
  await look.look();
  await look.look();
  expect([look.newer, told.length, asked.length]).toEqual(['1.1.0', 1, 1]);
  const second = new UpdateCheck(program, store, () => {});
  await second.look();
  expect([second.newer, asked.length]).toEqual(['1.1.0', 1]);
  // After that time it asks again.
  const path = join(store, 'latest-version.json');
  for (const [age, asks] of [[CHECK_EVERY_MS + 1000, 2], [-60_000, 3]] as const) {
    writeFileSync(path, JSON.stringify({ asked: Date.now() - age, latest: '1.1.0' }));
    await new UpdateCheck(program, store, () => {}).look();
    expect(asked.length).toBe(asks);
  }
  for (const bad of ['{', '{"asked":1e99,"latest":"9.9.9"}', `{"asked":${Date.now()},"latest":"2.0.0\\u001b[2J"}`]) {
    writeFileSync(path, bad);
    const odd = new UpdateCheck(program, store, () => {});
    await odd.look();
    expect([null, '1.1.0']).toContain(odd.newer);
  }
  // A limit is not asked against for 6 hours. Nothing is said.
  rmSync(path);
  lead = () => new Response(null, { status: 429 });
  const before = asked.length;
  for (let i = 0; i < 2; i++) await new UpdateCheck(program, store, (text) => void told.push(text)).look();
  expect(asked.length).toBe(before + 1);
  rmSync(path);
  await server.stop(true);
  await new UpdateCheck(program, store, (text) => void told.push(text)).look();
  expect([told.length, existsSync(path), readdirSync(store)]).toEqual([1, false, []]);
});

test('the look goes on while the program runs', async () => {
  publish('1.0.0');
  const store = join(dir, 'data');
  const told: string[] = [];
  const stop = new UpdateCheck(program, store, (text) => void told.push(text)).start(20);
  while (asked.length === 0) await Bun.sleep(5);
  publish('1.2.0');
  writeFileSync(join(store, 'latest-version.json'), '{}');
  for (const end = Date.now() + 10_000; told.length === 0 && Date.now() < end;) await Bun.sleep(5);
  stop();
  expect(told).toEqual(['ad5m-emulator 1.2.0 is out, this is 1.0.0. Install it: ad5m-emulator update']);
  expect(readFileSync(program.path, 'utf8')).toBe(programOf('1.0.0'));
});

test('the way of Windows: the running program is renamed, one before it that still runs is put aside, and a failure restores both', () => {
  const at = (name: string) => join(dir, 'bin with ü', name);
  rmSync(program.path);
  const path = at('ad5m-emulator.exe');
  const has = () => Object.fromEntries(beside().map((name) => [name, readFileSync(at(name), 'utf8')]));
  writeFileSync(path, 'one');
  writeFileSync(at('ad5m-emulator.new.exe'), 'two');
  swapRunning(at('ad5m-emulator.new.exe'), path);
  expect(has()).toEqual({ 'ad5m-emulator.exe': 'two', 'ad5m-emulator.previous.exe': 'one' });
  // There is no new file: the last step fails.
  expect(() => swapRunning(at('ad5m-emulator.new.exe'), path)).toThrow('ENOENT');
  expect(has()).toEqual({ 'ad5m-emulator.exe': 'two', 'ad5m-emulator.previous.exe': 'one' });
  // Left by an earlier update. A file of the user with a similar name stays.
  writeFileSync(at('ad5m-emulator.old-123.exe'), 'zero');
  writeFileSync(at('ad5m-emulator.old-mine.exe'), 'mine');
  writeFileSync(at('ad5m-emulator.new.exe'), 'three');
  swapRunning(at('ad5m-emulator.new.exe'), path);
  expect(has()).toEqual({ 'ad5m-emulator.exe': 'three', 'ad5m-emulator.previous.exe': 'two', 'ad5m-emulator.old-mine.exe': 'mine' });
});
