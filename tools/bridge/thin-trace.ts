#!/usr/bin/env bun
// Makes a finished recording smaller by what nobody sees: fewer pictures of the
// screen per second, fewer whole pictures, UART times rounded down. States,
// deposition, console text, counters and all UART bytes stay as they are.
//
// Usage: bun tools/bridge/thin-trace.ts TRACE_DIR OUT_DIR [--fb-hz 5]
//        [--key-s 60] [--uart-us 1000]
//
//   --fb-hz N    pictures per virtual second at most
//   --key-s N    virtual seconds between two whole pictures; a seek reads the
//                chunks from the last one
//   --uart-us N  step of the UART time stamps
//
// States from before the machine published anything (virtual time 0) are left
// out. OUT_DIR must not exist.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  AD5M_FB_HEIGHT as H, AD5M_FB_WIDTH as W, AD5M_UART_RECORD_SIZE, Ad5mTwinStateLayout, Ad5mUartRecordLayout,
} from '../../web/src/twin/layout.gen.ts';
import { changedRects, drawRect, type FbRect } from '../../web/src/twin/screen-codec.ts';
import {
  decodeRect, encodeRecord, encodeRect, parseManifest, TRACE_TAG, type TraceChunkIndex, type TraceManifest, traceRecords, type TraceTag,
} from '../../web/src/twin/trace-records.ts';
import { indexTrace } from './index-trace.ts';

export interface ThinOptions { fbHz: number; keyS: number; uartUs: number }

export function thinTrace(dir: string, out: string, o: ThinOptions): TraceManifest {
  const old = parseManifest(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
  mkdirSync(out);
  const fbNs = BigInt(Math.round(1e9 / o.fbHz));
  const keyNs = BigInt(Math.round(o.keyS * 1e9));
  const cur = new Uint8ClampedArray(W * H * 4);
  const written = new Uint8ClampedArray(W * H * 4);
  let nextFb = 0n;
  let nextKey = 0n;
  const chunks: Omit<TraceChunkIndex, 'depositionsBefore'>[] = [];

  old.chunks.forEach((c, n) => {
    const raw = new Uint8Array(gunzipSync(readFileSync(join(dir, c.file))));
    const kept: Uint8Array[] = [];
    let start: bigint | null = null;
    let time = 0n;
    let keyframe = false;
    let state: Uint8Array | null = null;
    let rest: Uint8Array[] = [];
    const rect = (r: FbRect) => {
      const rgba = new Uint8Array(r.w * r.h * 4);
      for (let j = 0; j < r.h; j++) rgba.set(cur.subarray(((r.y + j) * W + r.x) * 4, ((r.y + j) * W + r.x + r.w) * 4), j * r.w * 4);
      kept.push(encodeRecord(TRACE_TAG.FB_RECT, encodeRect({ ...r, rgba })));
    };
    /** Writes the last state with everything that followed it. */
    const flush = (last: boolean) => {
      if (state) {
        kept.push(encodeRecord(TRACE_TAG.SNAPSHOT, state));
        const opens = start === null;
        start ??= time;
        if (opens) keyframe = old.framebuffer === 'omitted' || time >= nextKey;
        if (old.framebuffer === 'recorded' && (opens || last || time >= nextFb)) {
          if (opens && keyframe) {
            nextKey = time + keyNs;
            rect({ x: 0, y: 0, w: W, h: H });
          } else changedRects(new Uint32Array(written.buffer), new Uint32Array(cur.buffer), W, H).forEach(rect);
          written.set(cur);
          nextFb = time - (time % fbNs) + fbNs;
        }
      }
      if (!state && start === null) return;
      kept.push(...rest);
      rest = [];
    };
    const add = (tag: TraceTag, payload: Uint8Array) => rest.push(encodeRecord(tag, payload));
    for (const { tag, payload } of traceRecords(raw)) {
      const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      if (tag === TRACE_TAG.SNAPSHOT) {
        const ns = v.getBigUint64(Ad5mTwinStateLayout.vtime_ns, true);
        if (ns === 0n) continue;
        flush(false);
        state = payload;
        time = ns;
      } else if (tag === TRACE_TAG.FB_RECT) {
        drawRect(cur, W, decodeRect(payload));
      } else if (tag === TRACE_TAG.UART) {
        for (let r = 4; r < payload.length; r += AD5M_UART_RECORD_SIZE) {
          const us = v.getUint32(r + Ad5mUartRecordLayout.vtime_us, true);
          v.setUint32(r + Ad5mUartRecordLayout.vtime_us, us - (us % o.uartUs), true);
        }
        add(tag, payload);
      } else add(tag, payload);
    }
    flush(n === old.chunks.length - 1);
    if (start === null) throw new Error(`${c.file} holds no state after the start`);
    const gz = gzipSync(Buffer.concat(kept), { level: 9 });
    writeFileSync(join(out, c.file), gz);
    chunks.push({ file: c.file, startNs: String(start), endNs: c.endNs, byteLength: gz.byteLength, keyframe });
  });
  const manifest = parseManifest({ ...old, ...indexTrace(out, chunks) });
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

if (import.meta.main) {
  const { values: v, positionals: [dir, out] } = parseArgs({
    allowPositionals: true,
    options: { 'fb-hz': { type: 'string', default: '5' }, 'key-s': { type: 'string', default: '60' }, 'uart-us': { type: 'string', default: '1000' } },
  });
  const o = { fbHz: Number(v['fb-hz']), keyS: Number(v['key-s']), uartUs: Number(v['uart-us']) };
  if (!dir || !out || !(o.fbHz > 0) || !(o.keyS > 0) || !(Number.isSafeInteger(o.uartUs) && o.uartUs > 0)) {
    console.error('Usage: thin-trace.ts TRACE_DIR OUT_DIR [--fb-hz 5] [--key-s 60] [--uart-us 1000]');
    process.exit(2);
  }
  const m = thinTrace(dir, out, o);
  console.log(`${m.chunks.length} chunks, ${m.chunks.reduce((a, c) => a + c.byteLength, m.deposition?.byteLength ?? 0)} bytes`);
}
