#!/usr/bin/env bun
// Serves a twin region file, records it and replays the recording. Used by
// roundtrip.test.ts, and as a command against a running QEMU:
//
// Usage: bun tools/bridge/roundtrip.ts --twin FILE --out DIR [--duration-s 20]
//        [-- RECORDER_OPTIONS]
//
// Prints the recorded range and every difference between the first and last
// recorded state and the live state of the same virtual time. Exits 1 on a
// difference. The twin file is only read.
// SPDX-License-Identifier: GPL-2.0-or-later

import { join } from 'node:path';
import type { TwinSnapshot } from '../../web/src/twin/backend.ts';
import { parseSnapshot } from '../../web/src/twin/native-backend.ts';
import { AD5M_FB_HEIGHT, AD5M_FB_WIDTH } from '../../web/src/twin/layout.gen.ts';
import { ReplayBackend } from '../../web/src/twin/replay.ts';
import type { TraceManifest } from '../../web/src/twin/trace-records.ts';
import { decodeFrame, encodeFrame, FrameType } from './protocol.ts';

/** Leaf values by path. timeRatio depends on the wall clock, and the player counts its own pictures. */
export function fields(s: TwinSnapshot): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const walk = (v: unknown, path: string) => {
    if (typeof v === 'object' && v !== null) {
      for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
    } else if (path !== 'timeRatio' && path !== 'fbSeq') out[path] = v;
  };
  walk(s, '');
  return out;
}

export function diff(a: TwinSnapshot, b: TwinSnapshot): string[] {
  const [x, y] = [fields(a), fields(b)];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])]
    .filter((k) => !Object.is(x[k], y[k])).map((k) => `${k}: ${String(x[k])} != ${String(y[k])}`);
}

export async function until(what: string, ok: () => boolean): Promise<void> {
  for (const end = Date.now() + 40_000; !ok(); await Bun.sleep(10)) {
    if (Date.now() > end) throw new Error(`Timed out: ${what}`);
  }
}

const SCREEN_LAG_NS = 150_000_000n;

export interface RoundTrip {
  manifest: TraceManifest;
  first: TwinSnapshot;
  last: TwinSnapshot;
  /** Live states of the same virtual times as `first` and `last`. */
  liveFirst: TwinSnapshot | undefined;
  liveLast: TwinSnapshot | undefined;
  /** States the live client got, also from before and after the recording. */
  liveStates: number;
  /** What the replay offers the page as the screen after the last state. */
  framebuffer: Uint8ClampedArray | null;
  /** Seeks compared with the live screen of that time, and those that differed. */
  seeks: number;
  wrongScreens: string[];
}

export interface RoundTripOptions {
  twin: string;
  trace: string;
  /** The recording runs from the first state until this resolves. */
  run: (live: LiveClient) => Promise<void>;
  bridgeArgs?: string[];
  recorderArgs?: string[];
  /** Runs once the live client receives states, before the recorder starts. */
  before?: (live: LiveClient) => Promise<void>;
  /** Limit for the whole recording. */
  timeoutS?: number;
}

/** A second client of the bridge: the reference for the recording. */
export class LiveClient {
  readonly states = new Map<bigint, TwinSnapshot>();
  latest: TwinSnapshot | null = null;
  readonly screen = new Uint8ClampedArray(AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4);
  /** Hash of the screen from a time on. */
  readonly screens: { ns: bigint; hash: number | bigint }[] = [];
  private changed = false;

  constructor(readonly socket: WebSocket) {
    socket.binaryType = 'arraybuffer';
    socket.onmessage = (ev) => {
      const frame = decodeFrame(new Uint8Array(ev.data as ArrayBuffer));
      if (frame?.type === FrameType.FB_DIRTY) this.draw(frame.payload);
      if (frame?.type !== FrameType.SNAPSHOT) return;
      const snap = parseSnapshot(frame.payload);
      if (!snap) return;
      this.latest = snap;
      this.states.set(snap.vtimeNs, snap);
      if (this.changed) this.screens.push({ ns: snap.vtimeNs, hash: Bun.hash(this.screen) });
      this.changed = false;
    };
  }

  private draw(p: Uint8Array): void {
    const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const [x, y, w, h] = [4, 6, 8, 10].map((o) => dv.getUint16(o, true)) as [number, number, number, number];
    for (let j = 0; j < h; j++) this.screen.set(p.subarray(12 + j * w * 4, 12 + (j + 1) * w * 4), ((y + j) * AD5M_FB_WIDTH + x) * 4);
    this.changed = true;
  }

  command(op: number, arg0: number, arg1: number, arg2 = 0): void {
    const cmd = new Uint8Array(32);
    const dv = new DataView(cmd.buffer);
    [op, arg0, arg1, arg2].forEach((v, i) => dv.setUint32(i * 4, v, true));
    this.socket.send(new Uint8Array(encodeFrame(FrameType.COMMAND, cmd)));
  }
}

export async function roundTrip(o: RoundTripOptions): Promise<RoundTrip> {
  const timeout = (o.timeoutS ?? 120) * 1000;
  const bridge = Bun.spawn(['bun', join(import.meta.dir, 'bridge.ts'), '--twin', o.twin, '--port', '0', ...(o.bridgeArgs ?? [])],
    { timeout, stdout: 'pipe', stderr: 'inherit' });
  const procs: { kill(): void; exited: Promise<number> }[] = [bridge];
  let live: LiveClient | null = null;
  try {
    const { value } = await bridge.stdout.getReader().read();
    const url = /ws:\S+/.exec(new TextDecoder().decode(value))?.[0];
    if (!url) throw new Error('The bridge printed no URL');

    // The live client joins before the recorder and leaves after it.
    const client = new LiveClient(new WebSocket(url));
    live = client;
    await until('live states', () => client.states.size > 0);
    await o.before?.(client);

    const recorder = Bun.spawn(['bun', join(import.meta.dir, 'record.ts'), '--url', url, '--out', o.trace, ...(o.recorderArgs ?? [])],
      { timeout, stdout: 'pipe', stderr: 'inherit' });
    procs.push(recorder);
    const said = await recorder.stdout.getReader().read();
    if (!new TextDecoder().decode(said.value).includes('recording')) throw new Error('The recorder did not start');
    await o.run(client);
    recorder.kill('SIGTERM');
    const code = await recorder.exited;
    if (code !== 0) throw new Error(`The recorder exited with ${code}`);
    await Bun.sleep(100);
  } finally {
    live?.socket.close();
    for (const p of procs) p.kill();
    await Promise.all(procs.map((p) => p.exited));
  }

  const manifest = await Bun.file(join(o.trace, 'manifest.json')).json() as TraceManifest;
  const http = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: (req) => new Response(Bun.file(join(o.trace, new URL(req.url).pathname.slice(1)))),
  });
  const replay = new ReplayBackend(`http://127.0.0.1:${http.port}`);
  try {
    await replay.start();
    if (replay.status().phase !== 'running') throw new Error(JSON.stringify(replay.status()));
    replay.pause();
    await replay.seek(BigInt(manifest.chunks[0]!.startNs));
    const first = replay.snapshot()!;
    await replay.seek(BigInt(manifest.durationNs));
    const last = replay.snapshot()!;
    const framebuffer = replay.framebuffer()?.slice() ?? null;
    const wrongScreens: string[] = [];
    let seeks = 0;
    if (framebuffer) {
      // Backwards and forwards, so that a screen left from the seek before shows.
      const from = first.vtimeNs;
      const span = last.vtimeNs - from;
      for (const k of [100, 3, 71, 38, 95, 20, 55, 12, 83, 47, 1, 64, 0, 29, 100]) {
        await replay.seek(from + (span * BigInt(k)) / 100n);
        const at = replay.snapshot()!.vtimeNs;
        const hash = Bun.hash(replay.framebuffer()!);
        // The recorder may keep a picture for up to 0.1 s.
        const now = live!.screens.filter((s) => s.ns <= at);
        const ok = now.filter((s, i) => i === now.length - 1 || now[i + 1]!.ns >= at - SCREEN_LAG_NS);
        seeks++;
        if (!ok.some((s) => s.hash === hash)) wrongScreens.push(`${(Number(at) / 1e9).toFixed(2)} s`);
      }
    }
    return {
      manifest, first, last, liveFirst: live!.states.get(first.vtimeNs), liveLast: live!.states.get(last.vtimeNs),
      liveStates: live!.states.size, framebuffer, seeks, wrongScreens,
    };
  } finally {
    replay.dispose();
    await http.stop(true);
  }
}

/** Prints the comparison; true if the recording equals the live run. */
export function report(r: RoundTrip): boolean {
  let bad = r.wrongScreens.length;
  for (const [name, got, want] of [['first', r.first, r.liveFirst], ['last', r.last, r.liveLast]] as const) {
    const d = want ? diff(got, want) : ['no live state with this virtual time'];
    bad += d.length;
    console.log(`${name}: ${(Number(got.vtimeNs) / 1e9).toFixed(3)} s virtual, ${Object.keys(fields(got)).length} fields, ${d.length} differences`);
    for (const line of d) console.log(`  ${line}`);
  }
  const bytes = r.manifest.chunks.reduce((a, c) => a + c.byteLength, r.manifest.deposition?.byteLength ?? 0);
  console.log(`screen: ${r.manifest.framebuffer}, ${r.seeks} seeks, ${r.wrongScreens.length} wrong ${r.wrongScreens.join(', ')}`);
  console.log(`${r.manifest.chunks.length} chunks, ${bytes} bytes`);
  return bad === 0;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const split = argv.indexOf('--');
  const own = split < 0 ? argv : argv.slice(0, split);
  const arg = (name: string) => (own.includes(name) ? own[own.indexOf(name) + 1] : undefined);
  const twin = arg('--twin');
  const trace = arg('--out');
  const durationS = Number(arg('--duration-s') ?? 20);
  if (!twin || !trace || !(durationS > 0)) {
    console.error('Usage: roundtrip.ts --twin FILE --out DIR [--duration-s 20] [-- RECORDER_OPTIONS]');
    process.exit(2);
  }
  const r = await roundTrip({
    twin, trace, bridgeArgs: ['--read-only'], timeoutS: durationS + 30,
    recorderArgs: split < 0 ? [] : argv.slice(split + 1), run: () => Bun.sleep(durationS * 1000),
  });
  process.exit(report(r) ? 0 : 1);
}
