// All deposition records of a recording in one small file, so that a seek can
// show the plastic of earlier chunks without loading them. Layout in
// docs/trace-format.md: each uint32 of a record minus the same one of the record
// before it, stored as 32 byte planes, gzip outside.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DepositionBatch } from './backend';
import { AD5M_DEP_RECORD_SIZE as SIZE } from './layout.gen';
import { readDepositions } from './replay-codec';
import { TRACE_TAG, traceRecords } from './trace-records';

const WORDS = SIZE / 4;

/** The deposition records of decompressed chunks, in order. */
export function depositionRecords(chunks: Iterable<Uint8Array>): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const chunk of chunks) {
    for (const { tag, payload } of traceRecords(chunk)) if (tag === TRACE_TAG.DEPOSITION) parts.push(payload.slice(4));
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function encodeDepositions(records: Uint8Array): Uint8Array {
  const n = records.length / SIZE;
  const v = new DataView(records.buffer, records.byteOffset, records.length);
  const out = new Uint8Array(records.length);
  for (let w = 0; w < WORDS; w++) {
    let last = 0;
    for (let i = 0; i < n; i++) {
      const word = v.getUint32(i * SIZE + w * 4, true);
      const d = word - last;
      last = word;
      for (let b = 0; b < 4; b++) out[(w * 4 + b) * n + i] = d >>> (8 * b);
    }
  }
  return out;
}

/** Throws unless the file holds exactly `count` records. */
export function decodeDepositions(planes: Uint8Array, count: number): Uint8Array {
  if (planes.length !== count * SIZE) throw new Error(`deposition file holds ${planes.length / SIZE} records, not ${count}`);
  const out = new Uint8Array(planes.length);
  const v = new DataView(out.buffer);
  for (let w = 0; w < WORDS; w++) {
    let word = 0;
    const p = w * 4 * count;
    for (let i = 0; i < count; i++) {
      word = (word + planes[p + i]! + planes[p + count + i]! * 0x100 + planes[p + 2 * count + i]! * 0x10000 + planes[p + 3 * count + i]! * 0x1000000) >>> 0;
      v.setUint32(i * SIZE + w * 4, word, true);
    }
  }
  return out;
}

export function depositionBatch(planes: Uint8Array, count: number): DepositionBatch {
  return readDepositions(new DataView(decodeDepositions(planes, count).buffer), 0, count);
}
