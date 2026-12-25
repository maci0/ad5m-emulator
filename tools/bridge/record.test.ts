// The recorder with a machine that is switched on only once it records.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { AD5M_TWIN_STATE_SIZE } from '../../web/src/twin/layout.gen.ts';
import { encodeFrame, FrameType } from './protocol.ts';

const SCRATCH = resolve(import.meta.dir, '../../.scratch');

function state(ns: bigint): Uint8Array<ArrayBuffer> {
  // The time ratio follows the state.
  const bytes = new Uint8Array(AD5M_TWIN_STATE_SIZE + 4);
  new DataView(bytes.buffer).setBigUint64(8, ns, true);
  return new Uint8Array(encodeFrame(FrameType.SNAPSHOT, bytes));
}

test('says that it records while the machine is paused at time 0, and drops that state', async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH, 'record-'));
  let peer: ServerWebSocket<undefined> | null = null;
  let heard: () => void = () => {};
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: (req, s) => (s.upgrade(req, { data: undefined }) ? undefined : new Response(null, { status: 400 })),
    websocket: {
      open(ws: ServerWebSocket<undefined>) { peer = ws; ws.send(state(0n)); },
      pong: () => heard(),
      message(ws, data) { if (typeof data !== 'string') ws.send(data); },
    },
  });
  const recorder = Bun.spawn(['bun', join(import.meta.dir, 'record.ts'), '--url', `ws://127.0.0.1:${server.port}/`, '--out', dir],
    { timeout: 60_000, stdout: 'pipe', stderr: 'inherit' });
  try {
    const said = await recorder.stdout.getReader().read();
    expect(new TextDecoder().decode(said.value)).toContain('recording');
    for (const ms of [20n, 40n, 60n]) peer!.send(state(ms * 1_000_000n));
    // Its answer comes after it has the states.
    await new Promise<void>((done) => {
      heard = done;
      peer!.ping();
    });
    recorder.kill('SIGTERM');
    expect(await recorder.exited).toBe(0);
    const manifest = await Bun.file(join(dir, 'manifest.json')).json() as { durationNs: string; chunks: { startNs: string }[] };
    expect(manifest.chunks[0]?.startNs).toBe('20000000');
    expect(manifest.durationNs).toBe('60000000');
  } finally {
    recorder.kill();
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
