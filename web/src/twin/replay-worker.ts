// Web Worker that fetches, gunzips and decodes the files of a recording.
// SPDX-License-Identifier: GPL-2.0-or-later

import { fetchBytes } from '../fetch-bytes';
import type { DepositionBatch } from './backend';
import { depositionBatch } from './deposition-file';
import { type DecodedChunk, decodeTraceChunk, gunzip } from './replay-codec';

/** `records` is set for the deposition file. */
export type LoadRequest = { id: number; url: string; records?: number };
export type LoadReply =
  | { id: number; ok: true; decoded: DecodedChunk | DepositionBatch }
  | { id: number; ok: false; error: string };

self.onmessage = async (ev: MessageEvent<LoadRequest>) => {
  const { id, url, records } = ev.data;
  const reply = (r: LoadReply) => self.postMessage(r);
  try {
    const raw = await gunzip(await fetchBytes(url));
    reply({ id, ok: true, decoded: records === undefined ? decodeTraceChunk(raw) : depositionBatch(new Uint8Array(raw), records) });
  } catch (err) {
    reply({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
