// Download with a second and third attempt after a passing failure.
// SPDX-License-Identifier: GPL-2.0-or-later

const TIMEOUT_MS = 30_000;
const RETRY_AFTER_MS = [500, 2000];

export type FetchBytesOptions = { range?: { offset: number; length: number }; retryAfterMs?: readonly number[] };

/**
 * The body of `url`, or `range` of it. A broken connection and HTTP 408, 429
 * and 5xx are tried again; any other answer and a timeout are final.
 */
export async function fetchBytes(url: string, { range, retryAfterMs = RETRY_AFTER_MS }: FetchBytesOptions = {}): Promise<ArrayBuffer> {
  const init = range ? { headers: { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } } : {};
  for (let attempt = 0; ; attempt++) {
    let failure: unknown;
    let final = attempt >= retryAfterMs.length;
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status === (range ? 206 : 200)) return await res.arrayBuffer();
      await res.body?.cancel();
      failure = new Error(`HTTP ${res.status} fetching ${url}${range ? ' (range request)' : ''}`);
      final ||= !(res.status >= 500 || res.status === 408 || res.status === 429);
    } catch (err) {
      failure = err;
      final ||= err instanceof Error && err.name === 'TimeoutError';
    }
    if (final) throw failure;
    await new Promise((resolve) => setTimeout(resolve, retryAfterMs[attempt]));
  }
}
