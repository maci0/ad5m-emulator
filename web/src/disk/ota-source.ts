// Reads the official OTA package in verified chunks from the first source that
// works: a file the visitor picked, FlashForge's server, or a public archive.
// Every chunk is checked against the recipe, whatever its source.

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
  probeTimeoutMs?: number;
  /** For FlashForge's server, which is expected to refuse. Default: probeTimeoutMs. */
  vendorProbeTimeoutMs?: number;
  readTimeoutMs?: number;
  /** Ends all reads for good. They reject with the signal's reason. */
  signal?: AbortSignal;
}

/** No source could deliver the bytes. The message names each and its reason. */
export class OtaUnavailableError extends Error {
  constructor(readonly refused: OtaRefusal[]) {
    const why = refused.map((r) => `${r.source.label}: ${r.reason}`).join("; ");
    super(`No source for the firmware package. ${why || "The recipe lists none; pick a local file."}`);
    this.name = "OtaUnavailableError";
  }
}

class WrongBytesError extends Error {}

const PROBE_BYTES = 512;

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createOtaReader(ota: RecipeOta, options: OtaReaderOptions = {}): OtaReader {
  const doFetch = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const probeTimeoutMs = options.probeTimeoutMs ?? 10_000;
  const vendorProbeTimeoutMs = options.vendorProbeTimeoutMs ?? probeTimeoutMs;
  const stop = options.signal;
  const readTimeoutMs = options.readTimeoutMs ?? 60_000;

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

  async function fetchRange(url: string, offset: number, length: number, timeoutMs: number): Promise<Uint8Array> {
    // One Range header with one range is CORS-safelisted. Any other header
    // would force a preflight, which FlashForge's server rejects.
    const response = await doFetch(url, {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
      credentials: "omit",
      signal: stop ? AbortSignal.any([stop, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 206) {
      await response.body?.cancel(); // a 200 would send the whole package
      throw new Error(`answered HTTP ${response.status} to a range request`);
    }
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.byteLength !== length) {
      throw new Error(`sent ${data.byteLength} of ${length} bytes`);
    }
    return data;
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
    const { offset, length } = chunkRange(index);
    try {
      return await verified(index, await fetchRange(source.url, offset, length, readTimeoutMs));
    } catch (err) {
      if (err instanceof WrongBytesError) throw err;
      stop?.throwIfAborted();
      // One retry: a dropped connection is not a refusal.
      return verified(index, await fetchRange(source.url, offset, length, readTimeoutMs));
    }
  }

  async function select(): Promise<OtaSource> {
    const candidates = local ? [local.source, ...ota.sources] : ota.sources;
    const open = candidates.filter((source) => !refused.some((r) => r.source === source));
    // Ask all at once, so that a slow refusal costs only its own time.
    const probes = open.map((source) => {
      if (source === local?.source) return null;
      const timeoutMs = source.kind === "vendor" ? vendorProbeTimeoutMs : probeTimeoutMs;
      const probe = fetchRange(source.url, 0, Math.min(PROBE_BYTES, ota.size), timeoutMs);
      probe.catch(() => undefined); // may fail before its turn, or never get one
      return probe;
    });
    for (const [i, source] of open.entries()) {
      const probe = probes[i];
      if (probe) {
        try {
          await probe;
        } catch (err) {
          stop?.throwIfAborted();
          // Browsers report a CORS refusal only as a failed fetch.
          const text = err instanceof TypeError ? "not readable from this page (blocked by CORS or offline)" : message(err);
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
          refuse(source, message(err), err instanceof WrongBytesError);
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
