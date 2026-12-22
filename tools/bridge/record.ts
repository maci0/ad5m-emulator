#!/usr/bin/env bun
// Records a live bridge stream into the seekable ad5m-trace directory format
// specified in docs/trace-format.md (manifest.json + chunk-NNNN.bin.gz).
//
// Usage: bun tools/bridge/record.ts --url WS_URL --out DIR [--duration-s N]
//        [--chunk-s 2] [--no-fb] [--fb-every N]
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { AD5M_FB_HEIGHT, AD5M_FB_WIDTH, AD5M_TWIN_STATE_SIZE } from '../../web/src/twin/layout.gen.ts';
import type { MmioRegion } from '../../web/src/twin/backend.ts';
import { TRACE_TAG, type TraceChunkIndex, type TraceManifest } from '../../web/src/twin/replay-codec.ts';
import { FRAME_HEADER_SIZE, FrameType } from './protocol.ts';

interface RecordOptions {
  url: string;
  outDir: string;
  durationS: number;
  chunkNs: bigint;
  noFb: boolean;
  fbEvery: number;
}

function parseArgs(argv: string[]): RecordOptions {
  let url = '';
  let outDir = '';
  let durationS = 0;
  let chunkS = 2;
  let noFb = false;
  let fbEvery = 1;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--url' && next) {
      url = next;
      i++;
    } else if (arg === '--out' && next) {
      outDir = next;
      i++;
    } else if (arg === '--duration-s' && next) {
      durationS = Number.parseFloat(next);
      i++;
    } else if (arg === '--chunk-s' && next) {
      chunkS = Math.max(0.2, Number.parseFloat(next));
      i++;
    } else if (arg === '--no-fb') {
      noFb = true;
    } else if (arg === '--fb-every' && next) {
      fbEvery = Math.max(1, Number.parseInt(next, 10));
      i++;
    }
  }
  if (!url || !outDir) {
    throw new Error('Usage: record.ts --url WS_URL --out DIR [--duration-s N] [--chunk-s 2] [--no-fb] [--fb-every N]');
  }
  return {
    url,
    outDir,
    durationS,
    chunkNs: BigInt(Math.round(chunkS * 1e9)),
    noFb,
    fbEvery,
  };
}

function encodeTagged(tag: number, payload: Uint8Array, flags = 0): Uint8Array {
  const out = new Uint8Array(6 + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, tag);
  dv.setUint8(1, flags);
  dv.setUint32(2, payload.byteLength, true);
  out.set(payload, 6);
  return out;
}

const opts = parseArgs(process.argv.slice(2));
mkdirSync(opts.outDir, { recursive: true });

const chunks: TraceChunkIndex[] = [];
const mmioRegions: MmioRegion[] = [];
let curRecords: Uint8Array[] = [];
let curBytes = 0;
let curStartNs: bigint | null = null;
let curEndNs = 0n;
let fbSeen = 0;
let totalCompressed = 0;
let finished = false;

function flushChunk(keyframe: boolean): void {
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
    keyframe,
  });
  totalCompressed += gz.byteLength;
  curRecords = [];
  curBytes = 0;
  curStartNs = null;
}

function pushRecord(tag: number, payload: Uint8Array): void {
  const rec = encodeTagged(tag, payload);
  curRecords.push(rec);
  curBytes += rec.byteLength;
}

const ws = new WebSocket(opts.url);
ws.binaryType = 'arraybuffer';

function finish(): void {
  if (finished) return;
  finished = true;
  ws.close();
  flushChunk(chunks.length === 0);
  const durationNs = chunks.length > 0 ? BigInt(chunks[chunks.length - 1]!.endNs) : 0n;
  const manifest: TraceManifest = {
    format: 'ad5m-trace',
    version: 1,
    snapshotHz: 60,
    durationNs: durationNs.toString(),
    fbWidth: AD5M_FB_WIDTH,
    fbHeight: AD5M_FB_HEIGHT,
    mmioRegions,
    chunks,
  };
  writeFileSync(join(opts.outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(
    `[record] wrote ${opts.outDir}: ${chunks.length} chunk(s), ${totalCompressed} B gzip`,
  );
  process.exit(0);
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
      if (payload.byteLength < AD5M_TWIN_STATE_SIZE) break;
      const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const vtimeNs = pdv.getBigUint64(8, true);
      if (curStartNs === null) {
        curStartNs = vtimeNs;
      } else if (vtimeNs - curStartNs >= opts.chunkNs) {
        flushChunk(chunks.length === 0);
        curStartNs = vtimeNs;
      }
      curEndNs = vtimeNs;
      pushRecord(TRACE_TAG.SNAPSHOT, payload.slice(0, AD5M_TWIN_STATE_SIZE));
      break;
    }
    case FrameType.DEP_RECORDS: {
      // bridge payload: dropped u32, count u32, records...
      // trace payload: count u32, records...
      if (payload.byteLength < 8) break;
      pushRecord(TRACE_TAG.DEPOSITION, payload.slice(4));
      break;
    }
    case FrameType.UART_RECORDS: {
      if (payload.byteLength < 8) break;
      pushRecord(TRACE_TAG.UART, payload.slice(4));
      break;
    }
    case FrameType.MMIO_RECORDS: {
      if (payload.byteLength < 8) break;
      pushRecord(TRACE_TAG.MMIO, payload.slice(4));
      break;
    }
    case FrameType.FB_DIRTY: {
      if (opts.noFb || (fbSeen++ % opts.fbEvery) !== 0) break;
      pushRecord(TRACE_TAG.FB_RECT, payload.slice());
      break;
    }
    case FrameType.MMIO_COUNTS: {
      const count = Math.floor(payload.byteLength / 8);
      const out = new Uint8Array(4 + payload.byteLength);
      new DataView(out.buffer).setUint32(0, count, true);
      out.set(payload, 4);
      pushRecord(TRACE_TAG.MMIO_COUNTS, out);
      break;
    }
    case FrameType.DRAM_HEAT: {
      pushRecord(TRACE_TAG.DRAM_HEAT, payload.slice());
      break;
    }
    case FrameType.CONSOLE_OUT: {
      pushRecord(TRACE_TAG.CONSOLE, payload.slice());
      break;
    }
  }
};

ws.onerror = (ev) => {
  console.error('[record] websocket error', ev);
  finish();
};

ws.onclose = () => {
  finish();
};

if (opts.durationS > 0) {
  setTimeout(finish, opts.durationS * 1000);
}
process.on('SIGINT', finish);
process.on('SIGTERM', finish);
