// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start, stop } from './child.ts';
import { Connection } from './connection.ts';
import { Console } from './console.ts';
import { decodePng, encodePng } from './png.ts';
import { alive, below, killAll, type Process } from './processes.ts';
import { Random } from './random.ts';
import { now, TimeoutError, until, within } from './wait.ts';

const dir = mkdtempSync(join(tmpdir(), 'ad5m-lib-'));
afterAll(() => rmSync(dir, { recursive: true }));

// Says a line once it no longer acts on SIGTERM.
const DEAF = ['sh', '-c', "trap '' TERM; echo deaf; while :; do sleep 0.1; done"];

test('stop() ends a child that does not act on SIGTERM, and its guard', async () => {
  const before = below(process.pid);
  const child = start(DEAF, { stdout: 'pipe' });
  await (child.stdout as ReadableStream<Uint8Array>).getReader().read();
  const own = below(process.pid).find((p) => p.pid === child.pid);
  const at = now();
  await stop(child, 0.5);
  expect(now() - at).toBeGreaterThan(0.45);
  expect(child.signalCode).toBe('SIGKILL');
  expect(own).toBeDefined();
  expect(alive(own!)).toBe(false);
  await until('no process more than before', () => below(process.pid).filter(alive).length <= before.length, 5);
});

for (const [name, command] of [['acts', ['sleep', '60']], ['does not act', DEAF]] as const) {
  test(`a child that ${name} on SIGTERM ends when its test gets SIGKILL`, async () => {
    const runner = `const { start } = await import(${JSON.stringify(join(import.meta.dir, 'child.ts'))});
      start(${JSON.stringify(command)}, { stdout: 'ignore' }, 1); await Bun.sleep(300); console.log('up'); await Bun.sleep(60000);`;
    const run = Bun.spawn([process.execPath, '-e', runner], { stdout: 'pipe', stderr: 'inherit' });
    let processes: Process[] = [];
    try {
      await within('start', run.stdout.getReader().read(), 10);
      processes = below(run.pid);
      // The child and the guard, at least.
      expect(processes.length).toBeGreaterThanOrEqual(2);
      run.kill('SIGKILL');
      await run.exited;
      await until('end of all', () => !processes.some(alive), 5);
    } finally {
      run.kill('SIGKILL');
      killAll(processes);
    }
  });
}

test('a connection reads lines and bytes, has a limit, and sees the end', async () => {
  const path = join(dir, 'socket');
  let other: Socket | undefined;
  const server = createServer((s) => (other = s)).listen(path);
  const link = await Connection.open(path, 0.1);
  await until('other side', () => other, 5);
  other!.write('one\ntw');
  setTimeout(() => other!.write('o\nabcdef'), 30);
  expect(await link.readLine()).toBe('one');
  expect(await link.readLine()).toBe('two');
  expect((await link.readExactly(4)).toString()).toBe('abcd');
  expect((await link.read()).toString()).toBe('ef');
  await expect(link.read()).rejects.toThrow(TimeoutError);
  await Bun.sleep(150);
  other!.end('last');
  expect((await link.read()).toString()).toBe('last');
  expect((await link.read()).length).toBe(0);
  await expect(link.readLine()).rejects.toThrow('closed');
  link.close();
  server.close();
});

test('a held connection fills up, and has everything once it is read', async () => {
  const path = join(dir, 'held');
  const size = 4 * 2 ** 20; // more than a socket takes
  let peer: Socket | undefined;
  const server = createServer((socket) => {
    peer = socket;
    socket.write(Buffer.alloc(size, 1));
  }).listen(path);
  const link = await Connection.open(path, 5, 20, undefined, true);
  try {
    await until('the peer', () => peer, 5);
    await Bun.sleep(100);
    expect(peer!.writableLength).toBeGreaterThan(size / 2);
    link.socket.resume();
    expect((await link.readExactly(size)).every((byte) => byte === 1)).toBeTrue();
  } finally {
    link.close();
    server.close();
  }
});

test('a prompt from before a reset does not count after it, read or not', async () => {
  const path = join(dir, 'console');
  let other: Socket | undefined;
  const server = createServer((s) => (other = s)).listen(path);
  const con = await Console.open(path);
  try {
    await until('other side', () => other, 5);
    other!.write('boot login: later ');
    await con.expect(/boot/, 5);
    other!.write('login: ');
    await Bun.sleep(50);
    await con.forget();
    await expect(con.expect(/login: /, 0.2)).rejects.toThrow(TimeoutError);
    other!.write('second login: ');
    await con.expect(/second login: /, 5);
  } finally {
    con.close();
    server.close();
  }
});

test('opening a socket that never comes ends, at once if the process is gone', async () => {
  await expect(Connection.open(join(dir, 'none'), 1, 0.2)).rejects.toThrow(TimeoutError);
  const gone = (): void => {
    throw new Error('QEMU exited');
  };
  await expect(Connection.open(join(dir, 'none'), 1, 20, gone)).rejects.toThrow('QEMU exited');
});

test('a seed gives the same numbers, inside the ranges', () => {
  const draw = (seed: number | string): number[] => {
    const r = new Random(seed);
    return Array.from({ length: 200 }, () => r.randrange(4, 100, 4));
  };
  expect(draw(1)).toEqual(draw(1));
  expect(draw('usb 3')).not.toEqual(draw('usb 4'));
  expect(new Set(draw(7))).toEqual(new Set(Array.from({ length: 24 }, (_, i) => 4 + 4 * i)));
  const r = new Random(0);
  const words = Array.from({ length: 200 }, () => r.getrandbits(32));
  expect(Math.max(...words)).toBeGreaterThan(0xf0000000);
  expect(Math.min(...words)).toBeGreaterThanOrEqual(0);
  expect(new Set(Array.from({ length: 200 }, () => r.randint(1, 3)))).toEqual(new Set([1, 2, 3]));
  expect(new Set(r.randbytes(9000)).size).toBe(256);
  expect(() => r.randrange(0)).toThrow(RangeError);
});

test('PNG pictures: Bun reads ours, and we read what Bun writes', async () => {
  // Gradients and noise: Bun filters the rows with Sub, Up or Paeth.
  const [width, height] = [61, 48];
  const random = new Random('png');
  const at = (i: number): number => [0, i % 183, Math.floor(i / 183) * 5, random.getrandbits(8)][Math.floor(i / 183) >> 4 & 3]!;
  const rgb = Uint8Array.from({ length: width * height * 3 }, (_, i) => at(i));
  expect(decodePng(encodePng({ width, height, rgb }))).toEqual({ width, height, rgb });
  const theirs = await new Bun.Image(encodePng({ width, height, rgb })).png().bytes();
  expect(decodePng(theirs)).toEqual({ width, height, rgb });
  expect(() => decodePng(Buffer.from('GIF89a..'))).toThrow('not a PNG');
});
