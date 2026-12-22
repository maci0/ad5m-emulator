#!/usr/bin/env bun
// Adds what is derived from the chunks of a recording: the chapters, and the
// file with all deposition records that seeking needs. record.ts does this
// itself; run it on a recording made before these existed.
//
// Usage: bun tools/bridge/index-trace.ts TRACE_DIR
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ChapterFinder } from '../../web/src/twin/chapters.ts';
import { depositionRecords, encodeDepositions } from '../../web/src/twin/deposition-file.ts';
import { AD5M_DEP_RECORD_SIZE } from '../../web/src/twin/layout.gen.ts';
import { decodeTraceChunk } from '../../web/src/twin/replay-codec.ts';
import { DEPOSITION_FILE, parseManifest, type TraceChunkIndex, type TraceManifest } from '../../web/src/twin/trace-records.ts';

type Derived = Pick<TraceManifest, 'chapters' | 'deposition' | 'chunks'>;

/** Writes the deposition file and returns the manifest fields. */
export function indexTrace(dir: string, chunks: readonly Omit<TraceChunkIndex, 'depositionsBefore'>[]): Derived {
  const finder = new ChapterFinder();
  const parts: Uint8Array[] = [];
  let count = 0;
  const indexed = chunks.map((c) => {
    const raw = new Uint8Array(gunzipSync(readFileSync(join(dir, c.file))));
    finder.add(decodeTraceChunk(raw.buffer));
    const records = depositionRecords([raw]);
    parts.push(records);
    const depositionsBefore = count;
    count += records.length / AD5M_DEP_RECORD_SIZE;
    return { ...c, depositionsBefore };
  });
  let deposition: TraceManifest['deposition'] = null;
  if (count > 0) {
    const gz = gzipSync(encodeDepositions(Buffer.concat(parts)), { level: 9 });
    writeFileSync(join(dir, DEPOSITION_FILE), gz);
    deposition = { file: DEPOSITION_FILE, count, byteLength: gz.byteLength };
  }
  return { chapters: finder.chapters(), deposition, chunks: indexed };
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('Usage: index-trace.ts TRACE_DIR');
    process.exit(2);
  }
  const path = join(dir, 'manifest.json');
  const old = JSON.parse(readFileSync(path, 'utf8')) as TraceManifest;
  const manifest = parseManifest({ ...old, ...indexTrace(dir, old.chunks) });
  writeFileSync(path, JSON.stringify(manifest, null, 2));
  for (const c of manifest.chapters ?? []) console.log(`${(Number(c.ns) / 1e9).toFixed(3)} s ${c.id}`);
  const d = manifest.deposition;
  console.log(d ? `${d.count} deposition records, ${d.byteLength} bytes` : 'no deposition records');
}
