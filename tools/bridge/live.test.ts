// live.ts with a machine from fake-twin.c, and with a QEMU that fails. The clock
// that live.ts and run-native.sh give to QEMU.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AD5M_DEP_RING_LEN, DEP_RECORD_SIZE, HEADER_SIZE, parseHeader, STATE_OFF } from './layout.ts';
import { CLOSE_ENDED, decodeFrame, FrameType } from './protocol.ts';
import { hasTwinHeader } from './machine.ts';
import { until } from './roundtrip.ts';
import { placeTwin, type TwinPlace } from './twin-place.ts';

const ROOT = resolve(import.meta.dir, '../..');
const LIVE = join(import.meta.dir, 'live.ts');
const SCRATCH = join(ROOT, '.scratch');

let dir = '';
let site = '';
let twin = '';
let place: TwinPlace | undefined;
let writer: Bun.Subprocess;

beforeAll(async () => {
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(join(SCRATCH, 'livetest-'));
  site = join(dir, 'site');
  mkdirSync(site);
  writeFileSync(join(site, 'index.html'), '<title>page</title>');
  writeFileSync(join(dir, 'secret'), 'outside');
  place = placeTwin(dir);
  twin = place.twin;
  const fake = join(dir, 'fake-twin');
  const cc = Bun.spawnSync(['cc', '-O1', `-I${ROOT}/qemu/overlay/include/hw/ad5m`, '-o', fake, join(import.meta.dir, 'fake-twin.c'), '-lm'], { timeout: 60_000 });
  if (!cc.success) throw new Error(cc.stderr.toString());
  writer = Bun.spawn([fake, '--twin', twin], { timeout: 90_000, stderr: 'inherit' });
  await until('the header of the twin file', () => hasTwinHeader(twin));
});

afterAll(async () => {
  writer.kill();
  await writer.exited;
  place?.remove();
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
  throw new Error(`no address, exit code ${await proc.exited}: ${text}`);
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
    expect(page.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    const listening = Bun.spawnSync(['ss', '-Hltn'], { timeout: 60_000 }).stdout.toString();
    for (const port of [live.pagePort, live.port]) expect(listening.split('\n').filter((l) => l.includes(`:${port} `)).every((l) => l.includes(`127.0.0.1:${port} `))).toBe(true);

    const address = `127.0.0.1:${live.port}/?token=`;
    expect((await fetch(`http://${address}${live.token}`, { headers: { Origin: 'https://maci0.github.io' } })).status).toBe(403);
    expect((await fetch(`http://${address}${'0'.repeat(32)}`, { headers: { Origin: live.page.slice(0, -1) } })).status).toBe(401);
  } finally {
    live.proc.kill();
    await live.proc.exited;
  }
}, 60_000);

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
}, 60_000);

test('shows what QEMU said when it ends at once', async () => {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const [name, body] of [['qemu-system-arm', 'echo "machine ad5m: no such option" >&2; exit 3'], ['qemu-img', 'exit 0']] as const) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  for (const f of ['image', 'uImage', 'sunxi.dtb', 'Mainboard-1.bin', 'Eboard-1.hex', 'iap']) writeFileSync(join(bin, f), '');
  const r = Bun.spawnSync(['bun', LIVE, join(bin, 'image'), '--mcus', bin, '--kernel', join(bin, 'uImage'), '--iap', join(bin, 'iap'),
    '--qemu', join(bin, 'qemu-system-arm'), '--site', site], { timeout: 60_000 });
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain('QEMU exited with 3: machine ad5m: no such option');
  expect(r.stdout.toString()).not.toContain('http');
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
    [join(ROOT, 'scripts/run-native.sh'), ...common],
  ];
  const clock = (cmd: string[]) => {
    rmSync(seen, { force: true });
    Bun.spawnSync(cmd, { timeout: 60_000, env: { ...process.env, SEEN: seen, QEMU: at('qemu-system-arm') } });
    const args = readFileSync(seen, 'utf8').split('\n');
    // Without it QEMU starts a VNC server, and fails for want of a keymap.
    expect(args[args.indexOf('-display') + 1]).toBe('none');
    return ['-icount', '-global'].map((name) => args.flatMap((a, i) => (a === name && !args[i + 1]!.startsWith('ad5m-usb-stick.') ? [args[i + 1]] : [])));
  };
  for (const cmd of commands) {
    expect(clock(cmd)).toEqual([['shift=0,sleep=on,align=on'], ['n32g455-tim.burst-us=200']]);
    expect(clock([...cmd, '--icount', 'shift=1,sleep=on,align=on'])).toEqual([['shift=1,sleep=on,align=on'], ['n32g455-tim.burst-us=200']]);
    expect(clock([...cmd, '--icount', 'off'])[0]).toEqual([]);
  }
}, 60_000);

test('refuses to start from an image without a boot chain', () => {
  const run = (image: string) => Bun.spawnSync(['bun', LIVE, image, '--mcus', dir, '--flash-boot', '--qemu', '/bin/false', '--site', site], { timeout: 60_000 });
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

test('--attach names a file that no machine writes, without a trace', () => {
  const r = Bun.spawnSync(['bun', LIVE, '--attach', join(dir, 'secret'), '--site', site], { timeout: 60_000 });
  expect([r.exitCode, r.stderr.toString()]).toEqual([1, `live.ts: ${join(dir, 'secret')} is not the twin file of a machine that runs (run-native.sh --twin FILE)\n`]);
});

test('refuses contradicting options', () => {
  for (const args of [[], ['image'], ['image', '--mcus', 'x', '--direct', '--flash-boot'], ['image', '--mcus', 'x', '--emmc', 'hs400'], ['image', '--attach', twin], ['--attach', twin, '--no-add-ons'], ['--attach', twin, '--timed'], ['--attach', twin, '--port', '99999']]) {
    expect(Bun.spawnSync(['bun', LIVE, ...args], { timeout: 60_000 }).exitCode).toBe(2);
  }
});

test('the bridge takes the image of a stick from its page only, while the port is empty', async () => {
  const image = join(dir, 'stick.img');
  const origin = 'http://127.0.0.1:1';
  const token = 'a'.repeat(32);
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'bridge.ts'), '--twin', twin, '--port', '0', '--origin', origin, '--token', token, '--stick', image], { timeout: 60_000, stdout: 'pipe', stderr: 'inherit' });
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
    // Two pages at once: the second one is told what is so.
    const [begun, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const slow = fetch(`http://127.0.0.1:${port}/stick?token=${token}`, { method: 'PUT', headers: { Origin: origin }, body: new ReadableStream({
      async start(to) {
        to.enqueue(new Uint8Array(100_000).fill(120));
        begun.resolve();
        await go.promise;
        to.close();
      },
    }) });
    await begun.promise;
    // The first one empties the file when it has arrived.
    let second = await send(`${token}&size=512`, origin);
    while (second.status === 204) second = await send(`${token}&size=512`, origin);
    expect([second.status, await second.text()]).toEqual([409, 'Another page is writing its stick now']);
    go.resolve();
    expect((await slow).status).toBe(204);
    // Not the old file emptied, which btrfs writes to the disk when it is closed.
    const old = openSync(image, 'r');
    // The end of the stick is left out.
    expect((await send(`${token}&size=8004304896`, origin)).status).toBe(204);
    expect(fstatSync(old).size).toBe(100_000);
    closeSync(old);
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
}, 60_000);

test('the page hears why the machine waits, also one that comes later, and that it goes on', async () => {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'bridge.ts'), '--twin', twin, '--port', '0', '--token', 'a'.repeat(32), '--waits'], { timeout: 60_000, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
  try {
    let text = '';
    for await (const part of proc.stdout) if (/token=/.test(text += new TextDecoder().decode(part))) break;
    const url = /ws:\S+/.exec(text)![0];
    const told = (c: ReturnType<typeof client>) => c.frames.filter((f) => f.type === FrameType.WAITS).map((f) => new TextDecoder().decode(f.payload));
    const say = async (line: string) => {
      proc.stdin.write(`${line}\n`);
      await proc.stdin.flush();
    };
    const first = client(url);
    await until('a state', () => first.frames.some((f) => f.type === FrameType.SNAPSHOT));
    expect(told(first)).toEqual([]);
    await say('The printer waits: why.');
    await until('the reason', () => told(first).length === 1);
    const late = client(url);
    await until('the reason', () => told(late).length === 1);
    await say('');
    await until('the end', () => told(first).length === 2 && told(late).length === 2);
    expect([told(first), told(late)]).toEqual([['The printer waits: why.', ''], ['The printer waits: why.', '']]);
    // The end of its input is its end, for a system without signals.
    await proc.stdin.end();
    expect([await proc.exited, await first.closed, await late.closed]).toEqual([0, CLOSE_ENDED, CLOSE_ENDED]);
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 60_000);

test('a late client gets all plastic, also more than the socket takes at once', async () => {
  // Nobody writes this copy but the test.
  const still = join(dir, 'still.bin');
  copyFileSync(twin, still);
  const head = parseHeader(new Uint8Array(readFileSync(still).subarray(0, HEADER_SIZE))).offState + STATE_OFF.dep_head;
  const fd = openSync(still, 'r+');
  const word = (value: number) => writeSync(fd, new Uint8Array(Uint32Array.of(value).buffer), 0, 4, head);
  word(0);
  const token = 'a'.repeat(32);
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'bridge.ts'), '--twin', still, '--port', '0', '--token', token], { timeout: 60_000, stdout: 'pipe', stderr: 'inherit' });
  try {
    let text = '';
    for await (const part of proc.stdout) if (/token=/.test(text += new TextDecoder().decode(part))) break;
    const url = /ws:\S+/.exec(text)![0];
    const first = client(url);
    const records = (c: ReturnType<typeof client>) => c.frames.reduce((n, f) => n + (f.type === FrameType.DEP_RECORDS ? (f.payload.byteLength - 8) / DEP_RECORD_SIZE : 0), 0);
    await until('a state', () => first.frames.some((f) => f.type === FrameType.SNAPSHOT));
    const rings = 24;
    for (let i = 1; i <= rings; i++) {
      word(i * AD5M_DEP_RING_LEN);
      await until('the ring', () => records(first) === i * AD5M_DEP_RING_LEN);
    }
    const late = client(url);
    await until('a state', () => late.frames.some((f) => f.type === FrameType.SNAPSHOT));
    expect(records(late)).toBe(rings * AD5M_DEP_RING_LEN);
    expect(late.frames.find((f) => f.type === FrameType.FB_DIRTY)?.payload.byteLength).toBe(12 + 800 * 480 * 4);
  } finally {
    closeSync(fd);
    proc.kill();
    await proc.exited;
  }
}, 60_000);

test('QEMU ends with a live.ts that is killed, and nobody else writes to its kept disk until then', async () => {
  const bin = join(dir, 'killed');
  mkdirSync(bin);
  const at = (name: string) => join(bin, name);
  // It never gets ready, so live.ts waits for it.
  writeFileSync(at('qemu-system-arm'), `#!/bin/sh\necho $$ > ${at('pid')}\nexec sleep 50\n`, { mode: 0o755 });
  writeFileSync(at('qemu-img'), '#!/bin/sh\n', { mode: 0o755 });
  for (const f of ['image', 'kept', 'uImage', 'sunxi.dtb', 'Mainboard-1.bin', 'Eboard-1.hex', 'iap']) writeFileSync(at(f), '');
  const start = () => Bun.spawn(['bun', LIVE, at('image'), '--keep', at('kept'), '--mcus', bin, '--kernel', at('uImage'), '--iap', at('iap'), '--qemu', at('qemu-system-arm'), '--site', site],
    { timeout: 60_000, stdout: 'pipe', stderr: 'pipe' });
  const first = start();
  await until('QEMU', () => existsSync(at('pid')) && readFileSync(at('pid'), 'utf8').endsWith('\n'));
  const pid = readFileSync(at('pid'), 'utf8').trim();
  const second = start();
  const text = await new Response(second.stderr).text();
  expect([await second.exited, text]).toEqual([1, expect.stringContaining(`Another QEMU still uses ${at('kept')}. End it first: fuser "${at('kept')}" names its process.`)]);
  first.kill('SIGKILL');
  await until('the end of QEMU', () => {
    try {
      return readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ');
    } catch {
      return true; // ended, perhaps while it was read
    }
  });
}, 60_000);

test('Ctrl-C during the preparation ends without an error text', async () => {
  const bin = join(dir, 'early');
  mkdirSync(bin);
  // As in a terminal: the tool gets the signal too.
  for (const [name, body] of [['qemu-system-arm', 'exit 3'], ['qemu-img', 'kill -INT $PPID; exit 130']] as const) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const f of ['image', 'uImage', 'sunxi.dtb', 'Mainboard-1.bin', 'Eboard-1.hex', 'iap']) writeFileSync(join(bin, f), '');
  const proc = Bun.spawn(['bun', LIVE, join(bin, 'image'), '--mcus', bin, '--kernel', join(bin, 'uImage'), '--iap', join(bin, 'iap'), '--qemu', join(bin, 'qemu-system-arm'), '--site', site],
    { timeout: 60_000, stdout: 'pipe', stderr: 'pipe' });
  expect(await proc.exited).toBe(0);
  expect(await new Response(proc.stderr).text()).toBe('');
}, 60_000);

test('Ctrl-C is no error when a busy computer notices the end of the bridge first', async () => {
  const proc = Bun.spawn(['bun', LIVE, '--attach', twin, '--site', site], { timeout: 60_000, stdout: 'pipe', stderr: 'pipe', detached: true });
  let text = '';
  for await (const part of proc.stdout) if (/Ctrl-C/.test(text += new TextDecoder().decode(part))) break;
  const bridge = readFileSync(`/proc/${proc.pid}/task/${proc.pid}/children`, 'utf8').trim();
  expect(bridge).toMatch(/^\d+$/);
  process.kill(proc.pid, 'SIGSTOP');
  process.kill(-proc.pid, 'SIGINT');
  while (!/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${bridge}/stat`, 'utf8'))) await Bun.sleep(20);
  process.kill(proc.pid, 'SIGCONT');
  expect(await proc.exited).toBe(0);
  expect(await new Response(proc.stderr).text()).toBe('');
}, 60_000);

for (const signal of ['SIGINT', 'SIGHUP'] as const) test(`${signal === 'SIGINT' ? 'Ctrl-C' : 'a closed terminal'} reaches the whole process group and ends it without an error text`, async () => {
  const before = readdirSync(SCRATCH);
  const proc = Bun.spawn(['bun', LIVE, '--attach', twin, '--site', site], { timeout: 60_000, stdout: 'pipe', stderr: 'pipe', detached: true });
  let text = '';
  for await (const part of proc.stdout) if (/Ctrl-C/.test(text += new TextDecoder().decode(part))) break;
  process.kill(-proc.pid, signal);
  expect(await proc.exited).toBe(0);
  expect(await new Response(proc.stderr).text()).toBe('');
  expect(readdirSync(SCRATCH).filter((n) => n.startsWith('live-') && !before.includes(n))).toEqual([]);
}, 60_000);

test('started with nohup, the machine goes on when the terminal is closed', async () => {
  const bin = join(dir, 'nohup');
  mkdirSync(bin);
  const at = (name: string) => join(bin, name);
  // Like QEMU it ends at SIGHUP, whatever was set before. It never gets ready.
  writeFileSync(at('qemu-system-arm'), `#!/bin/sh\ntrap 'exit 0' HUP\necho $$ > ${at('pid')}\nwhile :; do sleep 0.1; done\n`, { mode: 0o755 });
  writeFileSync(at('qemu-img'), '#!/bin/sh\n', { mode: 0o755 });
  for (const f of ['image', 'uImage', 'sunxi.dtb', 'Mainboard-1.bin', 'Eboard-1.hex', 'iap']) writeFileSync(at(f), '');
  const attached = Bun.spawn(['nohup', 'bun', LIVE, '--attach', twin, '--site', site], { timeout: 60_000, stdout: 'pipe', stderr: 'pipe', detached: true });
  let text = '';
  for await (const part of attached.stdout) if (/Ctrl-C/.test(text += new TextDecoder().decode(part))) break;
  const page = /http:\/\/[^#]+/.exec(text)![0];
  const bridge = /native=(\d+)/.exec(text)![1];
  process.kill(-attached.pid, 'SIGHUP');
  await Bun.sleep(500);
  expect([(await fetch(page)).status, (await fetch(`http://127.0.0.1:${bridge}/`)).status]).toEqual([200, 401]);
  attached.kill('SIGINT');
  expect(await attached.exited).toBe(0);

  const whole = Bun.spawn(['nohup', 'bun', LIVE, at('image'), '--mcus', bin, '--kernel', at('uImage'), '--iap', at('iap'), '--qemu', at('qemu-system-arm'), '--site', site], { timeout: 60_000, stdout: 'ignore', stderr: 'ignore', detached: true });
  await until('QEMU', () => existsSync(at('pid')) && readFileSync(at('pid'), 'utf8').endsWith('\n'));
  const qemu = Number(readFileSync(at('pid'), 'utf8'));
  process.kill(-whole.pid, 'SIGHUP');
  await Bun.sleep(500);
  expect(readFileSync(`/proc/${qemu}/stat`, 'utf8')).not.toContain(') Z ');
  whole.kill('SIGTERM');
  process.kill(qemu, 'SIGTERM');
  expect(await whole.exited).toBe(0);
}, 60_000);
