#!/usr/bin/env bun
// Size of a recorded trace by record type, per minute of virtual time.
//
// Usage: bun tools/bridge/trace-size.ts TRACE_DIR
//
// "gzip" compresses each type alone, chunk by chunk, so the types add up to
// slightly more than the files.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { encodeRecord, TRACE_TAG, type TraceManifest, traceRecords } from '../../web/src/twin/trace-records.ts';

const dir = process.argv[2];
if (!dir) {
  console.error('Usage: trace-size.ts TRACE_DIR');
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as TraceManifest;
const start = BigInt(manifest.chunks[0]?.startNs ?? 0);
const minutes = Number(BigInt(manifest.durationNs) - start) / 60e9;
const names = new Map(Object.entries(TRACE_TAG).map(([k, v]) => [v, k]));
const sum = new Map<string, { records: number; raw: number; gzip: number }>();

for (const c of manifest.chunks) {
  const raw = gunzipSync(readFileSync(join(dir, c.file)));
  const parts = new Map<string, Uint8Array[]>();
  for (const { tag, payload } of traceRecords(raw)) {
    const name = names.get(tag)!;
    parts.set(name, [...(parts.get(name) ?? []), encodeRecord(tag, payload)]);
  }
  for (const [name, list] of parts) {
    const s = sum.get(name) ?? { records: 0, raw: 0, gzip: 0 };
    const all = Buffer.concat(list);
    sum.set(name, { records: s.records + list.length, raw: s.raw + all.length, gzip: s.gzip + gzipSync(all).length });
  }
}

const files = manifest.chunks.reduce((a, c) => a + c.byteLength, manifest.deposition?.byteLength ?? 0);
const row = (name: string, ...v: number[]) => console.log(name.padEnd(12) + v.map((x) => Math.round(x).toLocaleString('en').padStart(14)).join(''));
console.log(`${(minutes * 60).toFixed(1)} s virtual, ${manifest.chunks.length} chunks, ${files.toLocaleString('en')} bytes`);
console.log(`${'per minute'.padEnd(12)}${['records', 'raw bytes', 'gzip bytes'].map((h) => h.padStart(14)).join('')}`);
for (const [name, s] of [...sum].sort((a, b) => b[1].gzip - a[1].gzip)) row(name, s.records / minutes, s.raw / minutes, s.gzip / minutes);
console.log(`files per minute: ${Math.round(files / minutes).toLocaleString('en')} bytes`);
