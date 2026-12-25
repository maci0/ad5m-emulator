// download() of tools/rootfs/build.sh against a server that ends each answer early.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from './inputs.ts';

const BODY = Buffer.from(Array.from({ length: 65536 }, (_, i) => i & 255));
const ALL = 1 << 20;
const script = readFileSync(join(import.meta.dir, '../../tools/rootfs/build.sh'), 'utf8');
const download = /^download\(\) \{[^]*?\n\}\n/m.exec(script)![0];

interface Server {
  /** Bytes sent of each answer. */
  piece: number;
  ranges?: boolean;
  /** Left by an earlier run. */
  part?: Uint8Array | string;
  missing?: boolean;
  /** Number of the request that gets a 503. */
  busy?: number;
}

async function fetchFrom(body: Buffer, { piece, ranges = true, part, missing = false, busy }: Server): Promise<{ code: number; got: Buffer | null; asked: (string | null)[] }> {
  const asked: (string | null)[] = [];
  const server = createServer((socket) => {
    let request = '';
    socket.on('error', () => {});
    socket.on('data', (data) => {
      request += data.toString('latin1');
      if (!request.includes('\r\n\r\n')) return;
      const want = /^range: (.*)\r$/im.exec(request)?.[1] ?? null;
      request = '';
      asked.push(want);
      const start = want && ranges ? Number(want.slice(6, -1)) : 0;
      const rest = body.subarray(start);
      if (asked.length === busy) return void socket.end('HTTP/1.1 503 Busy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      const status = missing ? 404 : start === 0 ? 200 : rest.length ? 206 : 416;
      const range = start && rest.length ? `Content-Range: bytes ${start}-${body.length - 1}/${body.length}\r\n` : '';
      socket.write(`HTTP/1.1 ${status} Answer\r\n${range}Content-Length: ${rest.length}\r\nConnection: close\r\n\r\n`);
      socket.end(rest.subarray(0, piece));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const dir = mkdtempSync(join(tmpdir(), 'ad5m-download-'));
  try {
    const out = join(dir, 'file');
    if (part !== undefined) writeFileSync(`${out}.part`, part);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/file`;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toLowerCase().endsWith('_proxy')));
    const child = Bun.spawn(['bash', '-euc', `${download}\ndownload "$@"`, '-', url, out, sha256(BODY)], {
      env: { ...env, RETRY_S: '0' }, stdout: 'ignore', stderr: 'ignore', timeout: 60_000,
    });
    return { code: await child.exited, got: existsSync(out) ? readFileSync(out) : null, asked };
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('goes on where it ended', async () => {
  const third = Math.floor(BODY.length / 3) + 1;
  expect(await fetchFrom(BODY, { piece: third })).toEqual({ code: 0, got: BODY, asked: [null, `bytes=${third}-`, `bytes=${2 * third}-`] });
}, 60_000);

test('a busy server costs nothing of the part', async () => {
  const half = BODY.length / 2;
  expect(await fetchFrom(BODY, { piece: half, busy: 2 })).toEqual({ code: 0, got: BODY, asked: [null, `bytes=${half}-`, `bytes=${half}-`] });
}, 60_000);

test('takes the part of an earlier run', async () => {
  expect(await fetchFrom(BODY, { piece: ALL, part: BODY.subarray(0, 1000) })).toEqual({ code: 0, got: BODY, asked: ['bytes=1000-'] });
  expect(await fetchFrom(BODY, { piece: ALL, part: BODY })).toMatchObject({ code: 0, got: BODY });
}, 60_000);

test('starts again where going on is no use', async () => {
  const deaf = await fetchFrom(BODY, { piece: ALL, ranges: false, part: BODY.subarray(0, 1000) });
  expect(deaf).toMatchObject({ code: 0, got: BODY });
  expect(deaf.asked).toHaveLength(2);
  const other = await fetchFrom(BODY, { piece: ALL, part: 'another file' });
  expect(other).toMatchObject({ code: 0, got: BODY });
  expect(other.asked[1]).toBeNull();
}, 60_000);

test('gives up', async () => {
  const five = Array.from({ length: 5 }, () => null);
  expect(await fetchFrom(Buffer.from('wrong'.repeat(100)), { piece: ALL })).toEqual({ code: 1, got: null, asked: five });
  expect(await fetchFrom(Buffer.from('no such file'), { piece: ALL, missing: true })).toEqual({ code: 1, got: null, asked: five });
}, 60_000);
