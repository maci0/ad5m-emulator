#!/usr/bin/env bun
// Records a live bridge stream into the seekable ad5m-trace directory format
// specified in docs/trace-format.md (manifest.json + chunk-NNNN.bin.gz).
//
// Usage: bun tools/bridge/record.ts --url WS_URL --out DIR [--duration-s N]
//        [--chunk-s 10] [--snapshot-hz 30] [--gauge-s 1] [--fb-hz 10]
//        [--key-s 30] [--no-fb]
//
// --chunk-s, --snapshot-hz and --gauge-s (MMIO counters and DRAM heat) count
// virtual time, so a slow guest does not make the trace larger. Deposition and
// UART records are never thinned.
//
// The screen is stored at most --fb-hz times per virtual second, as the tiles
// that changed. A chunk opens with the whole screen every --key-s. --no-fb
// leaves it out, and the manifest says so.
//
// Prints "[record] recording" once the first state has arrived. SIGTERM or
// SIGINT ends the recording cleanly.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs as parseCli } from 'node:util';
import { gzipSync } from 'node:zlib';
import { AD5M_FB_HEIGHT, AD5M_FB_WIDTH } from '../../web/src/twin/layout.gen.ts';
import type { MmioRegion } from '../../web/src/twin/backend.ts';
import { OLD_STATE_SIZE } from '../../web/src/twin/hardware.ts';
import { changedRects, type FbRect } from '../../web/src/twin/screen-codec.ts';
import { encodeRecord, encodeRect, TRACE_TAG, type TraceChunkIndex, type TraceManifest, type TraceTag } from '../../web/src/twin/trace-records.ts';
import { indexTrace } from './index-trace.ts';
import { FRAME_HEADER_SIZE, FrameType } from './protocol.ts';

const USAGE = 'Usage: record.ts --url WS_URL --out DIR [--duration-s N] [--chunk-s 10] [--snapshot-hz 30] [--gauge-s 1] [--fb-hz 10] [--key-s 30] [--no-fb]';

function parseArgs(argv: string[]) {
  const { values: v } = parseCli({
    args: argv,
    options: {
      url: { type: 'string' },
      out: { type: 'string' },
      'duration-s': { type: 'string', default: '0' },
      'chunk-s': { type: 'string', default: '10' },
      'snapshot-hz': { type: 'string', default: '30' },
      'gauge-s': { type: 'string', default: '1' },
      'fb-hz': { type: 'string', default: '10' },
      'key-s': { type: 'string', default: '30' },
      'no-fb': { type: 'boolean', default: false },
    },
  });
  const num = (name: 'duration-s' | 'chunk-s' | 'snapshot-hz' | 'gauge-s' | 'fb-hz' | 'key-s', min: number, max: number) => {
    const n = Number(v[name]);
    if (!(n >= min && n <= max)) throw new Error(`--${name} must be ${min} to ${max}`);
    return n;
  };
  if (!v.url || !v.out) throw new Error('--url and --out are required');
  return {
    url: v.url,
    outDir: v.out,
    durationS: num('duration-s', 0, 86400),
    chunkNs: BigInt(Math.round(num('chunk-s', 0.2, 600) * 1e9)),
    snapshotHz: num('snapshot-hz', 0.1, 60),
    gaugeNs: BigInt(Math.round(num('gauge-s', 0, 600) * 1e9)),
    fb: !v['no-fb'],
    fbNs: BigInt(Math.round(1e9 / num('fb-hz', 0.1, 60))),
    keyNs: BigInt(Math.round(num('key-s', 0, 86400) * 1e9)),
  };
}

let opts: ReturnType<typeof parseArgs>;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
  process.exit(2);
}
mkdirSync(opts.outDir, { recursive: true });

const chunks: Omit<TraceChunkIndex, 'depositionsBefore'>[] = [];
const mmioRegions: MmioRegion[] = [];
let curRecords: Uint8Array[] = [];
let curBytes = 0;
let curStartNs: bigint | null = null;
let curEndNs = 0n;
let curKey = false;
/** The live screen and the one last written, as RGBA. */
const screen = new Uint8Array(AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4);
const written = new Uint8Array(screen.length);
let nextFbNs = 0n;
let nextKeyNs = 0n;
let totalCompressed = 0;
let finished = false;
const snapshotNs = BigInt(Math.round(1e9 / opts.snapshotHz));
let nextSnapshotNs = 0n;
let lastState: Uint8Array | null = null;
let announced = false;
let lastStateNs = 0n;
/** Records of states that were thinned out, waiting for the next kept one. */
let held: [tag: TraceTag, payload: Uint8Array][] = [];
const gaugeDueNs = new Map<number, bigint>();
const lost = { deposition: 0, uart: 0, mmio: 0 };

function flushChunk(): void {
  if (curRecords.length === 0 || curStartNs === null) return;
  const raw = new Uint8Array(curBytes);
  let off = 0;
  for (const r of curRecords) {
    raw.set(r, off);
    off += r.byteLength;
  }
  const gz = gzipSync(raw);
  const file = `chunk-${String(chunks.length).padStart(4, '0')}.bin.gz`;
  writeFileSync(join(opts.outDir, file), gz);
  chunks.push({
    file,
    startNs: curStartNs.toString(),
    endNs: curEndNs.toString(),
    byteLength: gz.byteLength,
    keyframe: curKey,
  });
  totalCompressed += gz.byteLength;
  curRecords = [];
  curBytes = 0;
  curStartNs = null;
}

function pushRecord(tag: TraceTag, payload: Uint8Array): void {
  const rec = encodeRecord(tag, payload);
  curRecords.push(rec);
  curBytes += rec.byteLength;
}

function pushScreen(rects: FbRect[]): void {
  for (const r of rects) {
    const rgba = new Uint8Array(r.w * r.h * 4);
    for (let j = 0; j < r.h; j++) {
      const from = ((r.y + j) * AD5M_FB_WIDTH + r.x) * 4;
      rgba.set(screen.subarray(from, from + r.w * 4), j * r.w * 4);
    }
    pushRecord(TRACE_TAG.FB_RECT, encodeRect({ ...r, rgba }));
  }
  written.set(screen);
}

function changes(): FbRect[] {
  return changedRects(new Uint32Array(written.buffer), new Uint32Array(screen.buffer), AD5M_FB_WIDTH, AD5M_FB_HEIGHT);
}

function pushSnapshot(state: Uint8Array, vtimeNs: bigint, final = false): void {
  if (curStartNs !== null && vtimeNs - curStartNs >= opts.chunkNs) flushChunk();
  const opens = curStartNs === null;
  curStartNs ??= vtimeNs;
  curEndNs = vtimeNs;
  pushRecord(TRACE_TAG.SNAPSHOT, state);
  if (opens) curKey = !opts.fb || vtimeNs >= nextKeyNs;
  if (opts.fb && (opens || final || vtimeNs >= nextFbNs)) {
    if (opens && curKey) {
      nextKeyNs = vtimeNs + opts.keyNs;
      pushScreen([{ x: 0, y: 0, w: AD5M_FB_WIDTH, h: AD5M_FB_HEIGHT }]);
    } else pushScreen(changes());
    nextFbNs = vtimeNs - (vtimeNs % opts.fbNs) + opts.fbNs;
  }
  for (const [tag, data] of held) pushRecord(tag, data);
  held = [];
}

/** Store data that belongs to the newest state, behind the first kept state that includes it. */
function put(tag: TraceTag, payload: Uint8Array): void {
  if (lastStateNs === curEndNs) pushRecord(tag, payload);
  else held.push([tag, payload]);
}

/** Bridge payload: dropped u32, count u32, records. Trace payload: count, records. */
function pushRing(tag: TraceTag, name: keyof typeof lost, payload: Uint8Array): void {
  if (payload.byteLength < 8 || lastState === null) return;
  lost[name] += new DataView(payload.buffer, payload.byteOffset).getUint32(0, true);
  put(tag, payload.slice(4));
}

/** Counters and heat are running totals, so the latest value stands for all. */
function gaugeDue(tag: number): boolean {
  if (lastState === null || lastStateNs < (gaugeDueNs.get(tag) ?? 0n)) return false;
  gaugeDueNs.set(tag, lastStateNs + opts.gaugeNs);
  return true;
}

// Bun's client can ping; the DOM type does not know it.
const ws = new WebSocket(opts.url) as WebSocket & { ping(): void };
ws.binaryType = 'arraybuffer';

function finish(): void {
  if (finished) return;
  finished = true;
  ws.close();
  // The final state is always kept, so the recording ends where the run did.
  if (lastState && lastStateNs > curEndNs) pushSnapshot(lastState, lastStateNs, true);
  else if (lastState && opts.fb) pushScreen(changes());
  flushChunk();
  const durationNs = chunks.length > 0 ? BigInt(chunks[chunks.length - 1]!.endNs) : 0n;
  const manifest: TraceManifest = {
    format: 'ad5m-trace',
    version: 1,
    snapshotHz: opts.snapshotHz,
    durationNs: durationNs.toString(),
    framebuffer: opts.fb ? 'recorded' : 'omitted',
    lost,
    fbWidth: AD5M_FB_WIDTH,
    fbHeight: AD5M_FB_HEIGHT,
    mmioRegions,
    ...indexTrace(opts.outDir, chunks),
  };
  writeFileSync(join(opts.outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(
    `[record] wrote ${opts.outDir}: ${chunks.length} chunk(s), ${totalCompressed} B gzip`,
  );
  if (lost.deposition + lost.uart + lost.mmio > 0) console.error(`[record] records lost before the bridge read them: ${JSON.stringify(lost)}`);
  process.exit(chunks.length > 0 ? 0 : 1);
}

ws.onmessage = (ev) => {
  if (!(ev.data instanceof ArrayBuffer)) return;
  const buf = new Uint8Array(ev.data);
  if (buf.byteLength < FRAME_HEADER_SIZE) return;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const type = dv.getUint8(1);
  const len = dv.getUint32(4, true);
  if (buf.byteLength < FRAME_HEADER_SIZE + len) return;
  const payload = buf.subarray(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + len);

  switch (type) {
    case FrameType.MMIO_DESC: {
      if (payload.byteLength < 4 || mmioRegions.length > 0) break;
      const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const count = pdv.getUint32(0, true);
      const dec = new TextDecoder();
      for (let i = 0; i < count; i++) {
        const off = 4 + i * 40;
        const nameBytes = payload.subarray(off, off + 24);
        const nul = nameBytes.indexOf(0);
        mmioRegions.push({
          name: dec.decode(nul >= 0 ? nameBytes.subarray(0, nul) : nameBytes),
          base: pdv.getUint32(off + 24, true),
          size: pdv.getUint32(off + 28, true),
          core: pdv.getUint32(off + 32, true),
          stub: (pdv.getUint32(off + 36, true) & 1) !== 0,
        });
      }
      break;
    }
    case FrameType.SNAPSHOT: {
      // The time ratio stands behind the state.
      const size = payload.byteLength - 4;
      if (size < OLD_STATE_SIZE) break;
      const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const vtimeNs = pdv.getBigUint64(8, true);
      // A machine is switched on only after this line: say it for a paused one too.
      if (!announced) console.log('[record] recording');
      announced = true;
      // Until its first period the machine has published nothing but zeros.
      if (vtimeNs === 0n) break;
      lastState = payload.slice(0, size);
      lastStateNs = vtimeNs;
      if (vtimeNs < nextSnapshotNs) break;
      nextSnapshotNs = vtimeNs - (vtimeNs % snapshotNs) + snapshotNs;
      pushSnapshot(lastState, vtimeNs);
      break;
    }
    case FrameType.DEP_RECORDS:
      pushRing(TRACE_TAG.DEPOSITION, 'deposition', payload);
      break;
    case FrameType.UART_RECORDS:
      pushRing(TRACE_TAG.UART, 'uart', payload);
      break;
    case FrameType.MMIO_RECORDS:
      pushRing(TRACE_TAG.MMIO, 'mmio', payload);
      break;
    case FrameType.FB_DIRTY: {
      const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const [x, y, w, h] = [4, 6, 8, 10].map((o) => pdv.getUint16(o, true)) as [number, number, number, number];
      for (let j = 0; j < h; j++) screen.set(payload.subarray(12 + j * w * 4, 12 + (j + 1) * w * 4), ((y + j) * AD5M_FB_WIDTH + x) * 4);
      break;
    }
    case FrameType.MMIO_COUNTS: {
      if (!gaugeDue(TRACE_TAG.MMIO_COUNTS)) break;
      const count = Math.min(mmioRegions.length, Math.floor(payload.byteLength / 8));
      const out = new Uint8Array(4 + count * 8);
      new DataView(out.buffer).setUint32(0, count, true);
      out.set(payload.subarray(0, count * 8), 4);
      put(TRACE_TAG.MMIO_COUNTS, out);
      break;
    }
    case FrameType.DRAM_HEAT: {
      if (gaugeDue(TRACE_TAG.DRAM_HEAT)) put(TRACE_TAG.DRAM_HEAT, payload.slice());
      break;
    }
    case FrameType.CONSOLE_OUT: {
      put(TRACE_TAG.CONSOLE, payload.slice());
      break;
    }
  }
};

/**
 * End the recording once everything the bridge sent before now has been
 * handled: the answer to a ping comes behind it. Gives up waiting after 10 s.
 */
function stop(): void {
  if (ws.readyState !== WebSocket.OPEN) return finish();
  ws.addEventListener('pong', finish);
  ws.ping();
  setTimeout(finish, 10_000);
}

ws.onerror = (ev) => {
  console.error('[record] websocket error', ev);
  finish();
};

ws.onclose = () => {
  finish();
};

if (opts.durationS > 0) {
  setTimeout(stop, opts.durationS * 1000);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
