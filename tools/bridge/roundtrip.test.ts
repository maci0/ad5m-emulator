// fake-twin -> bridge -> recorder -> replay. The first and last state of the
// recording must equal the live states of the same virtual time, field by field.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { TwinSnapshot } from '../../web/src/twin/backend.ts';
import { Ad5mFault, Ad5mInput } from '../../web/src/twin/layout.gen.ts';
import { parseSnapshot } from '../../web/src/twin/native-backend.ts';
import { ReplayBackend } from '../../web/src/twin/replay.ts';
import type { TraceManifest } from '../../web/src/twin/replay-codec.ts';
import { decodeFrame, encodeFrame, FrameType } from './protocol.ts';

const ROOT = resolve(import.meta.dir, '../..');
const RECORD_S = 2.5;

let dir = '';
const live = new Map<bigint, TwinSnapshot>();
let manifest: TraceManifest;
let first: TwinSnapshot;
let last: TwinSnapshot;

/** Leaf values by path. timeRatio depends on the wall clock and is not in the trace. */
function fields(s: TwinSnapshot): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const walk = (v: unknown, path: string) => {
    if (typeof v === 'object' && v !== null) {
      for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
    } else if (path !== 'timeRatio') out[path] = v;
  };
  walk(s, '');
  return out;
}

function diff(a: TwinSnapshot, b: TwinSnapshot): string[] {
  const [x, y] = [fields(a), fields(b)];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])]
    .filter((k) => !Object.is(x[k], y[k])).map((k) => `${k}: ${String(x[k])} != ${String(y[k])}`);
}

async function until(what: string, ok: () => boolean): Promise<void> {
  for (const end = Date.now() + 5000; !ok(); await Bun.sleep(10)) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
  }
}

function command(op: number, arg0: number, arg1: number): Uint8Array<ArrayBuffer> {
  const cmd = new Uint8Array(32);
  const dv = new DataView(cmd.buffer);
  [op, arg0, arg1].forEach((v, i) => dv.setUint32(i * 4, v, true));
  return new Uint8Array(encodeFrame(FrameType.COMMAND, cmd));
}

beforeAll(async () => {
  mkdirSync(join(ROOT, '.scratch'), { recursive: true });
  dir = mkdtempSync(join(ROOT, '.scratch/roundtrip-'));
  const fake = join(dir, 'fake-twin');
  const twin = join(dir, 'twin.bin');
  const cc = Bun.spawnSync(['cc', '-Wall', '-Werror', '-O1', `-I${ROOT}/qemu/overlay/include/hw/ad5m`,
    '-o', fake, join(import.meta.dir, 'fake-twin.c'), '-lm'], { timeout: 20_000 });
  if (!cc.success) throw new Error(cc.stderr.toString());

  const writer = Bun.spawn([fake, '--twin', twin], { timeout: 20_000, stderr: 'inherit' });
  const procs: { kill(): void; exited: Promise<number> }[] = [writer];
  let ws: WebSocket | null = null;
  try {
    // The bridge parses the header at start, so wait for the first state.
    await until('twin file', () => existsSync(twin) && Bun.file(twin).size > 0);
    await Bun.sleep(200);
    const bridge = Bun.spawn(['bun', join(import.meta.dir, 'bridge.ts'), '--twin', twin, '--port', '0'],
      { timeout: 20_000, stdout: 'pipe', stderr: 'inherit' });
    procs.push(bridge);
    const { value } = await bridge.stdout.getReader().read();
    const url = /ws:\S+/.exec(new TextDecoder().decode(value))?.[0];
    if (!url) throw new Error('The bridge printed no URL');

    // The live client joins before the recorder and leaves after it.
    const sock = new WebSocket(url);
    ws = sock;
    sock.binaryType = 'arraybuffer';
    sock.onmessage = (ev) => {
      const frame = decodeFrame(new Uint8Array(ev.data as ArrayBuffer));
      if (frame?.type !== FrameType.SNAPSHOT) return;
      const snap = parseSnapshot(frame.payload);
      if (snap) live.set(snap.vtimeNs, snap);
    };
    await until('live states', () => live.size > 5);
    sock.send(command(3, Ad5mInput.AD5M_IN_FILAMENT, 1));
    await Bun.sleep(100);

    const trace = join(dir, 'trace');
    const recorder = Bun.spawn(['bun', join(import.meta.dir, 'record.ts'), '--url', url, '--out', trace,
      '--duration-s', String(RECORD_S), '--chunk-s', '1'], { timeout: 20_000, stdout: 'ignore', stderr: 'inherit' });
    procs.push(recorder);
    await Bun.sleep(RECORD_S * 500);
    sock.send(command(2, Ad5mFault.AD5M_FAULT_AXIS_BLOCKED, 1));
    expect(await recorder.exited).toBe(0);
    await Bun.sleep(100);

    manifest = await Bun.file(join(trace, 'manifest.json')).json() as TraceManifest;
    const http = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: (req) => new Response(Bun.file(join(trace, new URL(req.url).pathname.slice(1)))),
    });
    const replay = new ReplayBackend(`http://127.0.0.1:${http.port}`);
    try {
      await replay.start();
      if (replay.status().phase !== 'running') throw new Error(JSON.stringify(replay.status()));
      replay.pause();
      await replay.seek(BigInt(manifest.chunks[0]!.startNs));
      first = replay.snapshot()!;
      await replay.seek(BigInt(manifest.durationNs));
      last = replay.snapshot()!;
    } finally {
      replay.dispose();
      await http.stop(true);
    }
  } finally {
    ws?.close();
    for (const p of procs) p.kill();
    await Promise.all(procs.map((p) => p.exited));
  }
}, 30_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('the recording spans several chunks and most of the requested time', () => {
  expect(manifest.chunks.length).toBeGreaterThan(1);
  expect(Number(last.vtimeNs - first.vtimeNs) / 1e9).toBeGreaterThan(RECORD_S * 0.6);
});

test('first recorded state equals the live state', () => {
  const ref = live.get(first.vtimeNs);
  expect(ref).toBeDefined();
  expect(diff(first, ref!)).toEqual([]);
});

test('last recorded state equals the live state', () => {
  const ref = live.get(last.vtimeNs);
  expect(ref).toBeDefined();
  expect(diff(last, ref!)).toEqual([]);
});

test('the comparison covers every field with data that changes', () => {
  const values = fields(last);
  expect(Object.entries(values).filter(([, v]) => !v).map(([k]) => k)).toEqual([]);
  const changed = diff(first, last).map((d) => d.split(':')[0]);
  for (const k of ['vtimeNs', 'pos.0', 'motorSteps.3', 'filamentMm', 'faults', 'fbSeq']) expect(changed).toContain(k);
  console.log(`compared ${Object.keys(values).length} fields; first ${first.vtimeNs} ns, last ${last.vtimeNs} ns`);
});

test('the comparison reports one altered field', () => {
  expect(diff(last, { ...last, fan: { ...last.fan, pcb: 0.5 } })).toHaveLength(1);
});
