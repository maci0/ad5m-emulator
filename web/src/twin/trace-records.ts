// The layout of a recording (docs/trace-format.md), defined once for the
// recorder, the player and the leak scanner. No browser or Node API here.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MmioRegion } from './backend';
import {
  AD5M_DEP_RECORD_SIZE,
  AD5M_DRAM_PAGES,
  AD5M_FB_HEIGHT,
  AD5M_FB_WIDTH,
  AD5M_MMIO_COUNT_SIZE,
  AD5M_MMIO_RECORD_SIZE,
  AD5M_TWIN_STATE_SIZE,
  AD5M_UART_RECORD_SIZE,
} from './layout.gen';
import { OLD_STATE_SIZE } from './hardware';

export const TRACE_TAG = {
  SNAPSHOT: 1,
  DEPOSITION: 2,
  UART: 3,
  MMIO: 4,
  FB_RECT: 5,
  MMIO_COUNTS: 6,
  DRAM_HEAT: 7,
  CONSOLE: 8,
} as const;

export type TraceTag = (typeof TRACE_TAG)[keyof typeof TRACE_TAG];

/** tag uint8, flags uint8 (0), payload length uint32. */
const RECORD_HEADER = 6;
/** x, y, w, h as uint16. */
const RECT_HEADER = 8;

export interface TraceRecord {
  tag: TraceTag;
  payload: Uint8Array;
}

export interface ScreenRect {
  x: number;
  y: number;
  w: number;
  h: number;
  /** 4 bytes per pixel: R, G, B, 255. */
  rgba: Uint8Array;
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

export function encodeRecord(tag: TraceTag, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(RECORD_HEADER + payload.byteLength);
  out[0] = tag;
  view(out).setUint32(2, payload.byteLength, true);
  out.set(payload, RECORD_HEADER);
  return out;
}

/** Payload of an FB_RECT record. */
export function encodeRect(r: ScreenRect): Uint8Array {
  const out = new Uint8Array(RECT_HEADER + r.rgba.byteLength);
  [r.x, r.y, r.w, r.h].forEach((v, i) => view(out).setUint16(i * 2, v, true));
  out.set(r.rgba, RECT_HEADER);
  return out;
}

export function decodeRect(payload: Uint8Array): ScreenRect {
  const [x, y, w, h] = [0, 2, 4, 6].map((o) => view(payload).getUint16(o, true)) as [number, number, number, number];
  return { x, y, w, h, rgba: payload.subarray(RECT_HEADER) };
}

const RING_SIZE: Partial<Record<TraceTag, number>> = {
  [TRACE_TAG.DEPOSITION]: AD5M_DEP_RECORD_SIZE,
  [TRACE_TAG.UART]: AD5M_UART_RECORD_SIZE,
  [TRACE_TAG.MMIO]: AD5M_MMIO_RECORD_SIZE,
  [TRACE_TAG.MMIO_COUNTS]: AD5M_MMIO_COUNT_SIZE,
};

function wellFormed(tag: number, p: Uint8Array): tag is TraceTag {
  if (tag === TRACE_TAG.SNAPSHOT) return p.length === AD5M_TWIN_STATE_SIZE || p.length === OLD_STATE_SIZE;
  if (tag === TRACE_TAG.DRAM_HEAT) return p.length === AD5M_DRAM_PAGES;
  if (tag === TRACE_TAG.CONSOLE) return true;
  if (tag === TRACE_TAG.FB_RECT) {
    if (p.length < RECT_HEADER) return false;
    const { x, y, w, h, rgba } = decodeRect(p);
    return w > 0 && h > 0 && x + w <= AD5M_FB_WIDTH && y + h <= AD5M_FB_HEIGHT && rgba.length === w * h * 4;
  }
  const size = RING_SIZE[tag as TraceTag];
  return size !== undefined && p.length >= 4 && p.length === 4 + view(p).getUint32(0, true) * size;
}

/** The records of a decompressed chunk. Throws unless every byte belongs to a well-formed one. */
export function traceRecords(chunk: Uint8Array): TraceRecord[] {
  const out: TraceRecord[] = [];
  if (chunk.length === 0) throw new Error('trace chunk is empty');
  for (let p = 0; p < chunk.length; ) {
    if (p + RECORD_HEADER > chunk.length) throw new Error(`trace chunk is cut off at byte ${p}`);
    const tag = chunk[p]!;
    const end = p + RECORD_HEADER + view(chunk).getUint32(p + 2, true);
    const payload = chunk.subarray(p + RECORD_HEADER, end);
    if (end > chunk.length || chunk[p + 1] !== 0 || !wellFormed(tag, payload)) {
      throw new Error(`trace chunk has a malformed record at byte ${p}`);
    }
    out.push({ tag, payload });
    p = end;
  }
  return out;
}

export interface TraceChunkIndex {
  file: string;
  startNs: string;
  endNs: string;
  byteLength: number;
  keyframe: boolean;
  /** Deposition records in all chunks before this one. */
  depositionsBefore: number;
}

export const DEPOSITION_FILE = 'deposition.bin.gz';

export const CHAPTER_IDS = ['power', 'kernel', 'home', 'homing', 'heating', 'first-layer', 'last-layer', 'done'] as const;
export type ChapterId = (typeof CHAPTER_IDS)[number];

export interface TraceChapter {
  id: ChapterId;
  ns: string;
}

export interface TraceManifest {
  format: 'ad5m-trace';
  version: 1;
  snapshotHz: number;
  durationNs: string;
  /** `omitted`: the screen was left out on purpose; show a neutral one. */
  framebuffer: 'omitted' | 'recorded';
  /** Ring records overwritten before the bridge read them. */
  lost: { deposition: number; uart: number; mmio: number };
  fbWidth: number;
  fbHeight: number;
  mmioRegions: MmioRegion[];
  chunks: TraceChunkIndex[];
  /** The records of all chunks once more, for seeking; null if there are none. */
  deposition: { file: string; count: number; byteLength: number } | null;
  /** In order of time; found in the records by chapters.ts. */
  chapters?: TraceChapter[];
}

/** Checks the fields that playback and the scanner depend on; throws otherwise. */
export function parseManifest(json: unknown): TraceManifest {
  const m = json as Partial<TraceManifest> | null;
  if (typeof m !== 'object' || m === null || m.format !== 'ad5m-trace' || m.version !== 1) throw new Error('not an ad5m-trace version 1 manifest');
  if (m.framebuffer !== 'omitted' && m.framebuffer !== 'recorded') throw new Error('manifest does not say whether the screen was recorded');
  if (!Array.isArray(m.mmioRegions) || !Array.isArray(m.chunks) || m.chunks.length === 0) throw new Error('manifest lists no chunks or no regions');
  const natural = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
  const d = m.deposition;
  if (d === undefined || (d !== null && (d.file !== DEPOSITION_FILE || !natural(d.count) || d.count === 0))) throw new Error('manifest has no deposition index');
  let deposited = 0;
  const ns = (v: unknown) => typeof v === 'string' && /^\d{1,20}$/.test(v);
  let end = 0n;
  for (const c of m.chunks) {
    // A plain name: a chunk always lies next to its manifest.
    if (typeof c?.file !== 'string' || !/^[\w-][\w.-]*$/.test(c.file) || !ns(c.startNs) || !ns(c.endNs)) throw new Error('manifest has a malformed chunk entry');
    if (BigInt(c.startNs) < end || BigInt(c.endNs) < BigInt(c.startNs)) throw new Error('manifest chunks are out of order');
    end = BigInt(c.endNs);
    if (!natural(c.depositionsBefore) || c.depositionsBefore < deposited || c.depositionsBefore > (d?.count ?? 0)) throw new Error('manifest has a malformed deposition index');
    deposited = c.depositionsBefore;
  }
  if (!ns(m.durationNs) || !m.chunks[0]!.keyframe) throw new Error('manifest has no duration or no first keyframe');
  let at = 0n;
  for (const c of m.chapters ?? []) {
    if (!CHAPTER_IDS.includes(c?.id) || !ns(c.ns) || BigInt(c.ns) < at || BigInt(c.ns) > end) throw new Error('manifest has a malformed chapter');
    at = BigInt(c.ns);
  }
  return m as TraceManifest;
}
