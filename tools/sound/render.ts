#!/usr/bin/env bun
// Plays a stretch of a recording through the page's sound engine into a wav
// file, picture by picture as the page does it, without a browser.
//
// Usage: bun tools/sound/render.ts TRACE_DIR OUT.wav [--from S] [--seconds S]
//   [--rate X] [--fps N] [--open] [--only NAME,...]
//
// --from      machine time, s; the start of the recording is the default
// --seconds   length of the wav, s (30)
// --rate      machine seconds per second (1), or "uneven": 0.3 to 1.2, stops included
// --fps       pictures per second (60)
// --open      door and lid open
// --only      only these: motors, a fan (part, heatbreak, ...), buzzer
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { Engine, type Frame, PLACES } from '../../web/src/audio/engine.ts';
import { Moves } from '../../web/src/audio/moves.ts';
import { FAN_NAMES } from '../../web/src/audio/voices.ts';
import { state, Watch } from '../../web/src/audio/watch.ts';
import { Timeline } from '../../web/src/scene/timeline.ts';
import type { DepositionBatch, TwinBackend, TwinSnapshot } from '../../web/src/twin/backend.ts';
import { decodeTraceChunk } from '../../web/src/twin/replay-codec.ts';
import { parseManifest } from '../../web/src/twin/trace-records.ts';

export const RATE = 48000;

interface Moment { s: TwinSnapshot; paths: DepositionBatch[] }

/** The states of a recording between two machine times, with the records that came with each. */
export function* moments(dir: string, from: number, to: number): Generator<Moment> {
  const man = parseManifest(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
  for (const c of man.chunks) {
    if (Number(c.endNs) / 1e9 < from || Number(c.startNs) / 1e9 > to) continue;
    const raw = new Uint8Array(gunzipSync(readFileSync(join(dir, c.file))));
    const d = decodeTraceChunk(raw.buffer);
    let done = 0;
    for (const [i, s] of d.snapshots.entries()) {
      const upTo = d.marks[i]!.depositions;
      const t = Number(s.vtimeNs) / 1e9;
      if (t >= from && t <= to) yield { s, paths: d.depositions.slice(done, upTo) };
      done = upTo;
    }
  }
}

/** Machine seconds per second at second `t` of a slow and busy computer: slower, faster, and two stops. */
function uneven(t: number): number {
  if ((t > 6 && t < 6.8) || (t > 14 && t < 14.12)) return 0;
  return 0.65 + 0.35 * Math.sin(t * 0.9) + 0.2 * Math.sin(t * 7.3);
}

export interface Options { from: number; seconds: number; rate: number | 'uneven'; fps: number; open: boolean; only: readonly string[] }

/** The wav's two channels. */
export function play(source: Iterable<Moment>, o: Options): [Float32Array, Float32Array] {
  const engine = new Engine(RATE);
  const moves = new Moves();
  const watch = new Watch();
  let deliver: (b: DepositionBatch) => void = () => {};
  let latest: TwinSnapshot | null = null;
  const twin = { onDeposition: (fn: typeof deliver) => { deliver = fn; return () => {}; }, snapshot: () => latest } as unknown as TwinBackend;
  const line = new Timeline(twin);
  let pieces: Float64Array[] = [];
  line.onRecords = (r) => pieces.push(moves.add(r, r.tEnd[r.count - 1]!));
  const left = new Float32Array(Math.round(o.seconds * RATE));
  const right = new Float32Array(left.length);
  const per = Math.round(RATE / o.fps);
  const pan = new Float32Array(PLACES.length * 2).fill(1);
  const all = o.only.length === 0;
  const feed = source[Symbol.iterator]();
  let coming = feed.next();
  let clock = coming.done ? 0 : Number(coming.value.s.vtimeNs) / 1e9;
  let jump = true;
  let still = 0;
  let before = -1n;
  for (let at = 0; at < left.length; at += per) {
    const rate = o.rate === 'uneven' ? Math.max(0, uneven(at / RATE)) : o.rate;
    clock += rate / o.fps;
    while (!coming.done && Number(coming.value.s.vtimeNs) / 1e9 <= clock) {
      latest = { ...coming.value.s, timeRatio: rate };
      for (const b of coming.value.paths) deliver(b);
      coming = feed.next();
    }
    line.tick(1 / o.fps);
    if (latest) {
      const s: TwinSnapshot = latest;
      pieces.push(moves.add(null, Number(s.vtimeNs) / 1e9));
      still = s.vtimeNs === before ? still + 1 / o.fps : 0;
      before = s.vtimeNs;
      const st = state(s);
      const frame: Frame = {
        now: line.now, rate, until: moves.until, moves: Float64Array.from(pieces.flatMap((p) => [...p])), happenings: watch.look(s),
        running: still < 0.3, present: true, jump, pan, ...st,
        closed: o.open ? 0 : st.closed,
        amps: all || o.only.includes('motors') ? st.amps : [0, 0, 0, 0],
        duty: st.duty.map((d, i) => (all || o.only.includes(FAN_NAMES[i]!) ? d : 0)),
      };
      pieces = [];
      jump = false;
      engine.tell(frame);
    }
    engine.render(left.subarray(at, at + per), right.subarray(at, at + per));
  }
  return [left, right];
}

export function wav(left: Float32Array, right: Float32Array): Uint8Array {
  const n = left.length;
  const v = new DataView(new ArrayBuffer(44 + n * 4));
  const text = (at: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); };
  text(0, 'RIFF');
  v.setUint32(4, 36 + n * 4, true);
  text(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 2, true);
  v.setUint32(24, RATE, true);
  v.setUint32(28, RATE * 4, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 16, true);
  text(36, 'data');
  v.setUint32(40, n * 4, true);
  for (let i = 0; i < n; i++) {
    v.setInt16(44 + i * 4, Math.round(left[i]! * 32767), true);
    v.setInt16(46 + i * 4, Math.round(right[i]! * 32767), true);
  }
  return new Uint8Array(v.buffer);
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: { from: { type: 'string', default: '0' }, seconds: { type: 'string', default: '30' }, rate: { type: 'string', default: '1' }, fps: { type: 'string', default: '60' }, open: { type: 'boolean', default: false }, only: { type: 'string', default: '' } },
  });
  const [dir, out] = positionals;
  const number = (name: 'from' | 'seconds' | 'rate' | 'fps', low: number): number => {
    const n = Number(values[name]);
    if (!Number.isFinite(n) || n < low) throw new Error(`--${name} wants a number from ${low}`);
    return n;
  };
  if (!dir || !out) throw new Error('usage: bun tools/sound/render.ts TRACE_DIR OUT.wav [--from S] [--seconds S] [--rate X] [--fps N] [--open] [--only NAME,...]');
  const o: Options = {
    from: number('from', 0), seconds: number('seconds', 0.1), rate: values.rate === 'uneven' ? 'uneven' : number('rate', 0.01), fps: number('fps', 1),
    open: values.open, only: values.only ? values.only.split(',') : [],
  };
  const start = performance.now();
  const [l, r] = play(moments(dir, o.from, o.from + o.seconds * (o.rate === 'uneven' ? 1.5 : o.rate) + 1), o);
  const took = (performance.now() - start) / 1000;
  writeFileSync(out, wav(l, r));
  let peak = 0;
  for (const c of [l, r]) for (const x of c) peak = Math.max(peak, Math.abs(x));
  console.log(`${out}: ${o.seconds} s, peak ${(20 * Math.log10(peak)).toFixed(1)} dBFS, made in ${took.toFixed(2)} s`);
}
