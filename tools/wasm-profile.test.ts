// The raw profile of a wasm64 build, made readable for llvm-profdata by wasm/test/profraw.ts.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { relativeCounters } from '../wasm/test/profraw';

const HEADER = 128, RECORD = 64, PLACE = 16;
const COUNTERS_AT = 0x5000n, RECORDS_AT = 0x9000n;

interface Fault { magic?: bigint; version?: bigint; bitmap?: bigint; vtables?: bigint; counters?: bigint }

/** Functions with the given numbers of counters, 5 bytes of names. `values`: bytes of the values of the first one, 0 for none. */
function profile(counts: readonly number[], values = 0, fault: Fault = {}): Uint8Array {
  const total = counts.reduce((a, b) => a + b, 0), names = HEADER + counts.length * RECORD + total * 8;
  const raw = new Uint8Array(names + 8 + values), v = new DataView(raw.buffer);
  const head = [fault.magic ?? 0xff6c70726f667281n, fault.version ?? 0x100000000000000an, 0n, BigInt(counts.length), 0n, fault.counters ?? BigInt(total), 0n, fault.bitmap ?? 0n, 0n, 5n, COUNTERS_AT - RECORDS_AT, 0n, 0n, fault.vtables ?? 0n, 0n, 0n];
  head.forEach((x, i) => v.setBigUint64(i * 8, x, true));
  let place = COUNTERS_AT;
  counts.forEach((n, i) => {
    const at = HEADER + i * RECORD;
    v.setBigUint64(at, BigInt(i) + 1n, true);
    v.setBigUint64(at + PLACE, place, true);
    v.setUint32(at + 48, n, true);
    if (i === 0 && values) v.setUint16(at + 54, 1, true);
    place += BigInt(n) * 8n;
  });
  raw.fill(7, names, names + 5);
  if (values) v.setUint32(names + 8, values, true);
  return raw;
}
const places = (raw: Uint8Array, n: number, from = 0): bigint[] =>
  Array.from({ length: n }, (_, i) => new DataView(raw.buffer).getBigInt64(from + HEADER + i * RECORD + PLACE, true));
// Counters of 3, 1 and 2 functions, seen from their records.
const WANT = [0n, 24n - 64n, 32n - 128n].map((d) => COUNTERS_AT - RECORDS_AT + d);

test('the place of the counters becomes relative to the record, and nothing else changes', () => {
  const raw = profile([3, 1, 2]), before = raw.slice();
  relativeCounters(raw);
  expect(places(raw, 3)).toEqual(WANT);
  for (let i = 0; i < 3; i++) for (const r of [raw, before]) r.fill(0, HEADER + i * RECORD + PLACE, HEADER + i * RECORD + PLACE + 8);
  expect(raw).toEqual(before);
});

test('several profiles in one file, the first with values', () => {
  const first = profile([3, 1, 2], 24), raw = new Uint8Array([...first, ...profile([3, 1, 2])]);
  relativeCounters(raw);
  expect(places(raw, 3)).toEqual(WANT);
  expect(places(raw, 3, first.length)).toEqual(WANT);
});

test('another format, counters that do not fill their section, and a file cut off are refused', () => {
  const faults: Fault[] = [{ magic: 1n }, { version: 9n }, { bitmap: 1n }, { vtables: 1n }];
  for (const f of faults) expect(() => relativeCounters(profile([3, 1], 0, f))).toThrow('not a raw profile of format 10');
  expect(() => relativeCounters(profile([3, 1], 0, { counters: 5n }))).toThrow('do not fill their section');
  expect(() => relativeCounters(profile([]))).toThrow('do not fill their section');
  expect(() => relativeCounters(profile([3, 1]).slice(0, -8))).toThrow('cut off');
  expect(() => relativeCounters(profile([3, 1]).slice(0, 100))).toThrow('not a raw profile');
});
