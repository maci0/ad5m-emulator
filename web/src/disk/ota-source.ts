// Reads the official OTA package in verified chunks from the first source that
// works: a file the visitor picked, FlashForge's server, or a public archive.
// Every chunk is checked against the recipe, whatever its source.

import { DownloadError, fetchBytes, type FetchBytesOptions, sha256Hex } from "../fetch-bytes";

export { sha256Hex };

/** `local`: a page served from the visitor's own computer, see tools/local.ts. */
export type OtaSourceKind = "vendor" | "archive" | "file" | "local";

export interface OtaSource {
  id: string;
  label: string;
  url: string;
  kind: OtaSourceKind;
}

export interface RecipeOta {
  size: number;
  sha256: string;
  chunk_bytes: number;
  /** SHA-256 of each chunk_bytes piece of the package, in order. */
  chunks: string[];
  /** In order of preference. */
  sources: OtaSource[];
}

export interface OtaRefusal {
  source: OtaSource;
  reason: string;
  /** It delivered bytes, but not those of the official package. */
  wrongBytes: boolean;
}

export interface OtaStatus {
  /** The source in use, or null before the first read and when all failed. */
  active: OtaSource | null;
  /** Sources given up for this session, oldest first. */
  refused: OtaRefusal[];
}

export interface OtaReader {
  /** Returns chunk `index`, already verified. Rejects with OtaUnavailableError. */
  readChunk(index: number): Promise<Uint8Array>;
  /**
   * Reads from a local package from now on. Rejects, and keeps the current
   * source, if the size or the first or last chunk is wrong. Reads by
   * Blob.slice, one chunk at a time.
   */
  useFile(file: Blob, name?: string): Promise<void>;
  /** Forgets refusals, for example after the network came back. */
  retry(): void;
  status(): OtaStatus;
  /** Calls back on every status change. Returns the unsubscribe function. */
  subscribe(listener: (status: OtaStatus) => void): () => void;
}

export interface OtaReaderOptions {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Until the first bytes of a source that is followed by another one. */
  probeTimeoutMs?: number;
  /** Limits of the reads. */
  limits?: Pick<FetchBytesOptions, "retryAfterMs" | "silentMs" | "behindOthersMs"> | undefined;
  /** A read failed and is tried again, or null: it goes on. */
  onTrouble?: ((text: string | null) => void) | undefined;
  /** So many bytes of a chunk have come. It can get less: after wrong bytes the chunk is loaded again. */
  onProgress?: ((index: number, bytes: number) => void) | undefined;
  /** Ends all reads for good. They reject with the signal's reason. */
  signal?: AbortSignal;
}

/** No source could deliver the bytes. The message names each and its reason. */
export class OtaUnavailableError extends Error {
  constructor(readonly refused: OtaRefusal[]) {
    const why = refused.map((r) => `${r.source.label}: ${r.reason}`).join("; ");
    super(`The firmware package could not be downloaded. ${why || "The recipe lists none; pick a local file."}`);
    this.name = "OtaUnavailableError";
  }
}

class WrongBytesError extends Error {}

const PROBE_BYTES = 512;

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createOtaReader(ota: RecipeOta, options: OtaReaderOptions = {}): OtaReader {
  const doFetch = options.fetch;
  const probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
  const stop = options.signal;

  const listeners = new Set<(status: OtaStatus) => void>();
  let local: { source: OtaSource; file: Blob } | null = null;
  let active: OtaSource | null = null;
  let refused: OtaRefusal[] = [];
  let selecting: Promise<OtaSource> | null = null;

  function status(): OtaStatus {
    return { active, refused: [...refused] };
  }

  function notify(): void {
    for (const listener of listeners) listener(status());
  }

  function refuse(source: OtaSource, reason: string, wrongBytes = false): void {
    if (!refused.some((r) => r.source === source)) refused.push({ source, reason, wrongBytes });
    if (active === source) active = null;
    notify();
  }

  /** Asks once whether this page may read the source at all, and whether it takes ranges. */
  function probe(source: OtaSource): Promise<ArrayBuffer> {
    return fetchBytes(source.url, {
      range: { offset: 0, length: Math.min(PROBE_BYTES, ota.size) }, retryAfterMs: [],
      silentMs: probeTimeoutMs, behindOthersMs: probeTimeoutMs, signal: stop, fetch: doFetch,
    });
  }

  function chunkRange(index: number): { offset: number; length: number } {
    const offset = index * ota.chunk_bytes;
    if (!Number.isInteger(index) || index < 0 || offset >= ota.size) {
      throw new RangeError(`OTA chunk ${index} is outside the package`);
    }
    return { offset, length: Math.min(ota.chunk_bytes, ota.size - offset) };
  }

  async function verified(index: number, data: Uint8Array): Promise<Uint8Array> {
    if ((await sha256Hex(data)) !== ota.chunks[index]) {
      throw new WrongBytesError(`chunk ${index} differs from the official package`);
    }
    return data;
  }

  async function readFileChunk(file: Blob, index: number): Promise<Uint8Array> {
    const { offset, length } = chunkRange(index);
    const data = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    if (data.byteLength !== length) throw new Error("the file changed or became shorter");
    return verified(index, data);
  }

  async function readFrom(source: OtaSource, index: number): Promise<Uint8Array> {
    if (local?.source === source) return readFileChunk(local.file, index);
    return new Uint8Array(await fetchBytes(source.url, {
      what: "The firmware package", range: chunkRange(index), sha256: ota.chunks[index],
      ...options.limits, onTrouble: options.onTrouble, signal: stop, fetch: doFetch,
      onProgress: (bytes) => options.onProgress?.(index, bytes),
    }));
  }

  async function select(): Promise<OtaSource> {
    const candidates = local ? [local.source, ...ota.sources] : ota.sources;
    const open = candidates.filter((source) => !refused.some((r) => r.source === source));
    // Ask all at once, so that a slow refusal costs only its own time.
    // The last one has to do in any case; its reads tell whether it does.
    const probes = open.map((source, i) => {
      if (source === local?.source || i === open.length - 1) return null;
      const asked = probe(source);
      asked.catch(() => undefined); // may fail before its turn, or never get one
      return asked;
    });
    for (const [i, source] of open.entries()) {
      const asked = probes[i];
      if (asked) {
        try {
          await asked;
        } catch (err) {
          stop?.throwIfAborted();
          // Browsers report a CORS refusal only as a failed fetch.
          const text = err instanceof DownloadError && err.kind === "broken" ? "the server could not be reached, or it lets no other page read the file" : message(err);
          refuse(source, text);
          continue;
        }
      }
      if (active === null) {
        active = source;
        notify();
      }
      return active; // useFile may have won the race
    }
    throw new OtaUnavailableError([...refused]);
  }

  async function current(): Promise<OtaSource> {
    if (active !== null) return active;
    selecting ??= select().finally(() => {
      selecting = null;
    });
    return selecting;
  }

  return {
    async readChunk(index) {
      chunkRange(index);
      for (;;) {
        const source = await current();
        try {
          return await readFrom(source, index);
        } catch (err) {
          stop?.throwIfAborted();
          refuse(source, message(err), err instanceof WrongBytesError || (err instanceof DownloadError && err.kind === "damaged"));
        }
      }
    },

    async useFile(file, name = "local file") {
      const source: OtaSource = { id: "file", label: name, url: "", kind: "file" };
      if (file.size !== ota.size) {
        const what = file.size < ota.size ? "is incomplete or another version" : "is another package";
        throw new Error(`${name} ${what}: it has ${file.size} bytes, the official package has ${ota.size}`);
      }
      try {
        await readFileChunk(file, 0);
        await readFileChunk(file, ota.chunks.length - 1);
      } catch (err) {
        throw new Error(`${name}: ${message(err)}`);
      }
      local = { source, file };
      active = source;
      notify();
    },

    retry() {
      refused = [];
      notify();
    },

    status,

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
