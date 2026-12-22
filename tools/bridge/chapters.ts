#!/usr/bin/env bun
// Finds the chapters of a recording. record.ts does this itself; run it on a
// recording made before chapters existed to add them to its manifest.
//
// Usage: bun tools/bridge/chapters.ts TRACE_DIR
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { ChapterFinder } from '../../web/src/twin/chapters.ts';
import { decodeTraceChunk } from '../../web/src/twin/replay-codec.ts';
import { parseManifest, type TraceChapter, type TraceChunkIndex } from '../../web/src/twin/trace-records.ts';

export function findChapters(dir: string, chunks: readonly TraceChunkIndex[]): TraceChapter[] {
  const finder = new ChapterFinder();
  for (const c of chunks) finder.add(decodeTraceChunk(new Uint8Array(gunzipSync(readFileSync(join(dir, c.file)))).buffer));
  return finder.chapters();
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('Usage: chapters.ts TRACE_DIR');
    process.exit(2);
  }
  const path = join(dir, 'manifest.json');
  const manifest = parseManifest(JSON.parse(readFileSync(path, 'utf8')));
  manifest.chapters = findChapters(dir, manifest.chunks);
  writeFileSync(path, JSON.stringify(manifest, null, 2));
  for (const c of manifest.chapters) console.log(`${(Number(c.ns) / 1e9).toFixed(3)} s ${c.id}`);
}
