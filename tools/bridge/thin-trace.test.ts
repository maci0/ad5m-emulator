// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  AD5M_DEP_RECORD_SIZE, AD5M_FB_HEIGHT as H, AD5M_FB_WIDTH as W, AD5M_TWIN_STATE_SIZE, AD5M_UART_RECORD_SIZE, Ad5mTwinStateLayout,
} from '../../web/src/twin/layout.gen.ts';
import { drawRect } from '../../web/src/twin/screen-codec.ts';
import { decodeRect, encodeRecord, encodeRect, TRACE_TAG, type TraceManifest, type TraceTag, traceRecords } from '../../web/src/twin/trace-records.ts';
import { thinTrace } from './thin-trace.ts';

const scratch = join(import.meta.dir, '../../.scratch');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'thin-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const MS = 1_000_000n;
const ring = (size: number, seed: number) => {
  const p = new Uint8Array(4 + size).map((_, i) => (i < 4 ? 0 : (seed * 7 + i) & 0x3f));
  p[0] = 1;
  return p;
};
const rect = (x: number, w: number, h: number, v: number) => encodeRect({ x, y: 0, w, h, rgba: new Uint8Array(w * h * 4).map((_, i) => (i % 4 === 3 ? 255 : v)) });

/** Three chunks of 1 s: a state and a new 16x16 picture every 100 ms. */
function record(dir: string): void {
  mkdirSync(dir);
  const chunks = [0, 1, 2].map((n) => {
    const out: Uint8Array[] = [];
    for (let i = 0; i < 10; i++) {
      const state = new Uint8Array(AD5M_TWIN_STATE_SIZE).fill(n + 1, 100);
      new DataView(state.buffer).setBigUint64(Ad5mTwinStateLayout.vtime_ns, BigInt(n * 1000 + i * 100) * MS, true);
      out.push(encodeRecord(TRACE_TAG.SNAPSHOT, state));
      out.push(encodeRecord(TRACE_TAG.FB_RECT, i === 0 ? rect(0, W, H, 7) : rect(32, 16, 16, n * 10 + i + 100)));
      out.push(encodeRecord(TRACE_TAG.DEPOSITION, ring(AD5M_DEP_RECORD_SIZE, i)), encodeRecord(TRACE_TAG.UART, ring(AD5M_UART_RECORD_SIZE, i)));
      out.push(encodeRecord(TRACE_TAG.CONSOLE, new TextEncoder().encode(`line ${n}.${i}\n`)));
    }
    const file = `chunk-000${n}.bin.gz`;
    const gz = gzipSync(Buffer.concat(out));
    writeFileSync(join(dir, file), gz);
    return { file, startNs: String(BigInt(n * 1000) * MS), endNs: String(BigInt(n * 1000 + 900) * MS), byteLength: gz.length, keyframe: true, depositionsBefore: n * 10 };
  });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    format: 'ad5m-trace', version: 1, snapshotHz: 10, durationNs: String(2900n * MS), framebuffer: 'recorded', lost: { deposition: 0, uart: 0, mmio: 0 },
    fbWidth: W, fbHeight: H, mmioRegions: [], chunks, deposition: { file: 'deposition.bin.gz', count: 30, byteLength: 1 },
  }));
}

/** Everything of a trace: payloads by type, the screen at each state, pictures and whole pictures. */
function read(dir: string) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as TraceManifest;
  const data = new Map<TraceTag, string>();
  const screens = new Map<bigint, number | bigint>();
  const fb = new Uint8ClampedArray(W * H * 4);
  let [ns, rects, whole] = [0n, 0, 0];
  for (const c of manifest.chunks) {
    for (const { tag, payload } of traceRecords(new Uint8Array(gunzipSync(readFileSync(join(dir, c.file)))))) {
      if (tag === TRACE_TAG.FB_RECT) {
        const r = decodeRect(payload);
        drawRect(fb, W, r);
        rects++;
        if (r.w === W && r.h === H) whole++;
      } else data.set(tag, (data.get(tag) ?? '') + Buffer.from(payload).toString('hex'));
      if (tag === TRACE_TAG.SNAPSHOT) ns = new DataView(payload.buffer, payload.byteOffset).getBigUint64(Ad5mTwinStateLayout.vtime_ns, true);
      screens.set(ns, Bun.hash(fb));
    }
  }
  return { manifest, data, screens, rects, whole };
}

test('keeps everything but pictures and UART time steps', () => {
  record(join(root, 'a'));
  thinTrace(join(root, 'a'), join(root, 'b'), { fbHz: 5, keyS: 2, uartUs: 1 });
  const [a, b] = [read(join(root, 'a')), read(join(root, 'b'))];
  for (const tag of [TRACE_TAG.DEPOSITION, TRACE_TAG.UART, TRACE_TAG.CONSOLE]) expect(b.data.get(tag)).toBe(a.data.get(tag)!);
  // The state of time 0 is from before the machine ran.
  expect(b.data.get(TRACE_TAG.SNAPSHOT)).toBe(a.data.get(TRACE_TAG.SNAPSHOT)!.slice(AD5M_TWIN_STATE_SIZE * 2));
  expect(b.manifest.chunks.map((c) => [c.startNs, c.keyframe])).toEqual([['100000000', true], ['1000000000', false], ['2000000000', false]]);
  expect(b.manifest.deposition!.count).toBe(30);
  expect(b.whole).toBeLessThan(a.whole);
  expect(b.rects).toBeLessThan(a.rects * 0.7);
  // Every picture is at most one period old, and the last one is exact.
  const times = [...a.screens.keys()];
  for (const [ns, hash] of b.screens) {
    expect(times.filter((t) => t <= ns && t >= ns - 200n * MS).map((t) => a.screens.get(t))).toContain(hash);
  }
  expect([...b.screens.values()].at(-1)).toBe([...a.screens.values()].at(-1)!);
});

test('rounds UART times down and leaves the bytes', () => {
  thinTrace(join(root, 'a'), join(root, 'c'), { fbHz: 10, keyS: 1, uartUs: 1000 });
  const words = (dir: string) => {
    const b = Buffer.from(read(join(root, dir)).data.get(TRACE_TAG.UART)!, 'hex');
    return Array.from({ length: b.length / 12 }, (_, i) => [b.readUInt32LE(i * 12 + 4), b.readUInt32LE(i * 12 + 8)] as const);
  };
  expect(words('c')).toEqual(words('a').map(([us, rest]) => [us - (us % 1000), rest] as const));
});
