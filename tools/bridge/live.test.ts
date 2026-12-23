// live.ts with a machine from fake-twin.c, and with a QEMU that fails. The clock
// that live.ts and run-native.sh give to QEMU.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CLOSE_ENDED, decodeFrame, FrameType } from './protocol.ts';
import { until } from './roundtrip.ts';

const ROOT = resolve(import.meta.dir, '../..');
const LIVE = join(import.meta.dir, 'live.ts');
const SCRATCH = join(ROOT, '.scratch');

let dir = '';
let site = '';
let twin = '';
let writer: Bun.Subprocess;

beforeAll(async () => {
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(join(SCRATCH, 'livetest-'));
  site = join(dir, 'site');
  mkdirSync(site);
  writeFileSync(join(site, 'index.html'), '<title>page</title>');
  writeFileSync(join(dir, 'secret'), 'outside');
  twin = join(dir, 'twin.bin');
  const fake = join(dir, 'fake-twin');
  const cc = Bun.spawnSync(['cc', '-O1', `-I${ROOT}/qemu/overlay/include/hw/ad5m`, '-o', fake, join(import.meta.dir, 'fake-twin.c'), '-lm'], { timeout: 20_000 });
  if (!cc.success) throw new Error(cc.stderr.toString());
  writer = Bun.spawn([fake, '--twin', twin], { timeout: 90_000, stderr: 'inherit' });
  await until('twin file', () => existsSync(twin) && Bun.file(twin).size > 0);
  await Bun.sleep(200);
});

afterAll(async () => {
  writer.kill();
  await writer.exited;
  rmSync(dir, { recursive: true, force: true });
});

async function attach() {
  const proc = Bun.spawn(['bun', LIVE, '--attach', twin, '--site', site], { timeout: 60_000, stdout: 'pipe', stderr: 'inherit' });
  let text = '';
  for await (const part of proc.stdout) {
    text += new TextDecoder().decode(part);
    const m = /Open (http:\/\/127\.0\.0\.1:(\d+)\/)#native=(\d+):([0-9a-f]{32})\n/.exec(text);
    if (m) return { proc, page: m[1]!, pagePort: Number(m[2]), port: Number(m[3]), token: m[4]! };
  }
  throw new Error(`no address: ${text}`);
}

/** Joins the bridge; collects the frame types and how it was closed. */
function client(url: string, origin?: string) {
  // Bun's client takes headers; the DOM type does not know it.
  const ws = new WebSocket(url, (origin ? { headers: { Origin: origin } } : undefined) as unknown as string[]);
  ws.binaryType = 'arraybuffer';
  const frames: { type: number; payload: Uint8Array }[] = [];
  const closed = new Promise<number>((done) => (ws.onclose = (ev) => done(ev.code)));
  ws.onmessage = (ev) => frames.push(decodeFrame(new Uint8Array(ev.data as ArrayBuffer))!);
  return { ws, frames, closed };
}

test('serves the page on the loopback address, and nothing outside it', async () => {
  const live = await attach();
  try {
    const page = await fetch(live.page);
    expect(await page.text()).toBe('<title>page</title>');
    expect(page.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
    expect((await fetch(`${live.page}%2e%2e/secret`)).status).toBe(404);
    // A foreign name that resolves to 127.0.0.1 must not read the page.
    expect((await fetch(live.page, { headers: { Host: `evil.example:${live.pagePort}` } })).status).toBe(403);
    const listening = Bun.spawnSync(['ss', '-Hltn'], { timeout: 5000 }).stdout.toString();
    for (const port of [live.pagePort, live.port]) expect(listening.split('\n').filter((l) => l.includes(`:${port} `)).every((l) => l.includes(`127.0.0.1:${port} `))).toBe(true);

    const address = `127.0.0.1:${live.port}/?token=`;
    expect((await fetch(`http://${address}${live.token}`, { headers: { Origin: 'https://maci0.github.io' } })).status).toBe(403);
    expect((await fetch(`http://${address}${'0'.repeat(32)}`, { headers: { Origin: live.page.slice(0, -1) } })).status).toBe(401);
  } finally {
    live.proc.kill();
    await live.proc.exited;
  }
}, 30_000);

test('a late client gets the plastic from before; the end closes it with a code, and nothing is left', async () => {
  const before = readdirSync(SCRATCH).filter((n) => /^live-/.test(n));
  const live = await attach();
  const url = `ws://127.0.0.1:${live.port}/?token=${live.token}`;
  const origin = live.page.slice(0, -1);
  const records = (c: ReturnType<typeof client>) => c.frames.filter((f) => f.type === FrameType.DEP_RECORDS).map((f) => Buffer.from(f.payload.subarray(8)).toString('hex')).join('');
  const first = client(url, origin);
  await until('deposition', () => records(first).length > 64 * 20);
  const seen = records(first);
  const late = client(url, origin);
  await until('a state', () => late.frames.some((f) => f.type === FrameType.SNAPSHOT));
  // The history comes before the first state.
  expect(late.frames.findIndex((f) => f.type === FrameType.DEP_RECORDS)).toBeLessThan(late.frames.findIndex((f) => f.type === FrameType.SNAPSHOT));
  expect(records(late)).toContain(seen);
  live.proc.kill('SIGINT');
  expect(await live.proc.exited).toBe(0);
  expect(await Promise.all([first.closed, late.closed])).toEqual([CLOSE_ENDED, CLOSE_ENDED]);
  for (const port of [live.port, live.pagePort]) expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  expect(readdirSync(SCRATCH).filter((n) => /^live-/.test(n) && !before.includes(n))).toEqual([]);
}, 30_000);

test('shows what QEMU said when it ends at once', async () => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const [name, body] of [['qemu-system-arm', 'echo "machine ad5m: no such option" >&2; exit 3'], ['qemu-img', 'exit 0']] as const) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  for (const f of ['image', 'uImage', 'sunxi.dtb', 'Mainboard-1.bin', 'Eboard-1.hex', 'iap']) writeFileSync(join(bin, f), '');
  const r = Bun.spawnSync(['bun', LIVE, join(bin, 'image'), '--mcus', bin, '--kernel', join(bin, 'uImage'), '--iap', join(bin, 'iap'),
    '--qemu', join(bin, 'qemu-system-arm'), '--site', site], { timeout: 20_000 });
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain('QEMU exited with 3: machine ad5m: no such option');
  expect(r.stdout.toString()).toBe('');
});

test('live.ts and run-native.sh start QEMU with the same clock, and --icount replaces it', () => {
  const bin = join(dir, 'clock');
  mkdirSync(bin);
  const seen = join(bin, 'seen');
  const files = { 'qemu-system-arm': '#!/bin/sh\nprintf "%s\\n" "$@" > "$SEEN"\nexit 3\n', 'qemu-img': '#!/bin/sh\n' };
  for (const [name, body] of Object.entries(files)) writeFileSync(join(bin, name), body, { mode: 0o755 });
  for (const f of ['image', 'uImage', 'sunxi.dtb', 'Mainboard-1.bin', 'Eboard-1.hex', 'iap']) writeFileSync(join(bin, f), '');
  const at = (name: string) => join(bin, name);
  const common = ['--mcus', bin, '--kernel', at('uImage'), '--iap', at('iap')];
  const commands = [
    ['bun', LIVE, at('image'), ...common, '--qemu', at('qemu-system-arm'), '--site', site],
    [join(ROOT, 'scripts/run-native.sh'), ...common, '--headless'],
  ];
  const clock = (cmd: string[]) => {
    rmSync(seen, { force: true });
    Bun.spawnSync(cmd, { timeout: 20_000, env: { ...process.env, SEEN: seen, QEMU: at('qemu-system-arm') } });
    const args = readFileSync(seen, 'utf8').split('\n');
    return ['-icount', '-global'].map((name) => args.flatMap((a, i) => (a === name && !args[i + 1]!.startsWith('ad5m-usb-stick.') ? [args[i + 1]] : [])));
  };
  for (const cmd of commands) {
    expect(clock(cmd)).toEqual([['shift=0,sleep=on,align=on'], ['n32g455-tim.burst-us=200']]);
    expect(clock([...cmd, '--icount', 'shift=1,sleep=on,align=on'])).toEqual([['shift=1,sleep=on,align=on'], ['n32g455-tim.burst-us=200']]);
    expect(clock([...cmd, '--icount', 'off'])[0]).toEqual([]);
  }
}, 30_000);

test('refuses to start from an image without a boot chain', () => {
  const run = (image: string) => Bun.spawnSync(['bun', LIVE, image, '--mcus', dir, '--flash-boot', '--qemu', '/bin/false', '--site', site], { timeout: 10_000 });
  const image = join(dir, 'blank.img');
  writeFileSync(image, Buffer.alloc(200 * 1024));
  const blank = run(image);
  expect(blank.exitCode).toBe(1);
  expect(blank.stderr.toString()).toContain('holds no boot chain');
  // With one the start goes on, here to the missing tools.
  const chain = Buffer.alloc(200 * 1024);
  chain.write('eGON.BT0', 128 * 1024 + 4, 'latin1');
  writeFileSync(image, chain);
  expect(run(image).stderr.toString()).not.toContain('holds no boot chain');
});

test('refuses contradicting options', () => {
  for (const args of [[], ['image'], ['image', '--mcus', 'x', '--direct', '--flash-boot'], ['image', '--attach', twin], ['--attach', twin, '--no-add-ons'], ['--attach', twin, '--port', '99999']]) {
    expect(Bun.spawnSync(['bun', LIVE, ...args], { timeout: 10_000 }).exitCode).toBe(2);
  }
});

test('the bridge takes the image of a stick from its page only, while the port is empty', async () => {
  const image = join(dir, 'stick.img');
  const origin = 'http://127.0.0.1:1';
  const token = 'a'.repeat(32);
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'bridge.ts'), '--twin', twin, '--port', '0', '--origin', origin, '--token', token, '--stick', image], { timeout: 20_000, stdout: 'pipe', stderr: 'inherit' });
  try {
    let text = '';
    for await (const part of proc.stdout) if (/token=/.test(text += new TextDecoder().decode(part))) break;
    const port = /127\.0\.0\.1:(\d+)/.exec(text)![1];
    const send = (query: string, from: string, method = 'PUT') => fetch(`http://127.0.0.1:${port}/stick?token=${query}`, { method, headers: { Origin: from }, ...(method === 'PUT' ? { body: 'x'.repeat(100_000) } : {}) });
    expect((await send('b'.repeat(32), origin)).status).toBe(401);
    expect((await send(token, 'https://maci0.github.io')).status).toBe(403);
    expect(existsSync(image)).toBe(false);
    const asked = await send(token, origin, 'OPTIONS');
    expect([asked.status, asked.headers.get('access-control-allow-origin'), asked.headers.get('access-control-allow-methods')]).toEqual([204, origin, 'PUT']);
    const taken = await send(token, origin);
    expect([taken.status, taken.headers.get('access-control-allow-origin')]).toEqual([204, origin]);
    expect(readFileSync(image, 'utf8')).toBe('x'.repeat(100_000));
    // The end of the stick is left out.
    expect((await send(`${token}&size=8004304896`, origin)).status).toBe(204);
    expect(statSync(image).size).toBe(8_004_304_896);
    expect(statSync(image).blocks * 512).toBeLessThan(1e6);
    // What the printer has written there, once it is out.
    const get = (query: string, from = origin) => fetch(`http://127.0.0.1:${port}/stick?token=${query}`, { headers: { Origin: from } });
    expect(await (await get(token)).json()).toEqual({ id: null });
    expect((await send(`${token}&size=1024&id=mine`, origin)).status).toBe(204);
    writeFileSync(image, `${'x'.repeat(100)}written`);
    const [who, part] = [await get(token), await get(`${token}&at=100&length=512`)];
    expect([await who.json(), await part.text(), part.headers.get('access-control-allow-origin')]).toEqual([{ id: 'mine' }, 'written', origin]);
    expect([(await get('b'.repeat(32))).status, (await get(token, 'https://maci0.github.io')).status]).toEqual([401, 403]);
    for (const wrong of ['at=-1&length=1', 'at=0&length=0', 'at=0&length=1e9', 'at=0', 'at=x&length=1']) expect((await get(`${token}&${wrong}`)).status).toBe(400);
    for (const wrong of ['8004304897', '-512', '1e12', 'x']) expect((await send(`${token}&size=${wrong}`, origin)).status).toBe(400);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 30_000);

test('Ctrl-C reaches the whole process group and ends it without an error text', async () => {
  const proc = Bun.spawn(['bun', LIVE, '--attach', twin, '--site', site], { timeout: 20_000, stdout: 'pipe', stderr: 'pipe', detached: true });
  let text = '';
  for await (const part of proc.stdout) if (/Ctrl-C/.test(text += new TextDecoder().decode(part))) break;
  process.kill(-proc.pid, 'SIGINT');
  expect(await proc.exited).toBe(0);
  expect(await new Response(proc.stderr).text()).toBe('');
}, 30_000);
