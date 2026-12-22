// Web Worker that fetches, gunzips and decodes AD5M trace chunks.
// SPDX-License-Identifier: GPL-2.0-or-later

import { decodeTraceChunk, gunzip } from './replay-codec';

interface DecodeRequest {
  id: number;
  url: string;
}

self.onmessage = async (ev: MessageEvent<DecodeRequest>) => {
  const { id, url } = ev.data;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    const gz = await res.arrayBuffer();
    const raw = await gunzip(gz);
    const decoded = decodeTraceChunk(raw);
    self.postMessage({ id, ok: true, decoded });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({ id, ok: false, error: message });
  }
};
