import { sha256Hex, type OtaReader, type RecipeOta } from "./ota-source";

/** A run of sectors. `off` is a byte offset into the OTA or the raw base data. */
export interface RecipeExtent {
  start: number;
  count: number;
  src: "zero" | "base" | "ota";
  off: number;
}

export interface BaseChunkMeta {
  id: number;
  off: number;
  comp_len: number;
  raw_len: number;
  raw_sha256: string;
  comp_sha256: string;
}

/** recipe.json, version 2. Written by tools/image/make_recipe.py. */
export interface DiskRecipe {
  version: 2;
  sector_size: number;
  disk_size: number;
  /** True if base.pack holds files that must not be published. */
  local_only: boolean;
  /** The base system can take add-ons such as Forge-X. Missing means false. */
  add_ons?: boolean;
  /** The display of Forge-X can read a USB stick on it. Missing means false. */
  forge_x_usb?: boolean;
  /** Sector in which the base system looks for a random seed, see seed.ts. Missing: it does not. */
  seed?: number;
  ota: RecipeOta;
  base: {
    compression: "gzip";
    chunk_bytes: number;
    pack_size: number;
    chunks: BaseChunkMeta[];
  };
  /** Sorted, without gaps, covering the whole disk. */
  extents: RecipeExtent[];
}

export interface PersistentChunkCache {
  get(key: string): Promise<Uint8Array | undefined>;
  set(key: string, data: Uint8Array): Promise<void>;
}

export interface DiskFetchers {
  ota: Pick<OtaReader, "readChunk">;
  /** `sha256` is that of the range, which is checked here as well. */
  fetchBaseRange: (offset: number, length: number, sha256: string) => Promise<Uint8Array>;
  decompressGzip?: (data: Uint8Array) => Promise<Uint8Array>;
  persistentCache?: PersistentChunkCache;
  maxCacheEntries?: number;
  readAheadChunks?: number;
}

export interface DiskResolver {
  read(offset: number, length: number): Promise<Uint8Array>;
  readonly size: number;
}

async function defaultDecompressGzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function findExtent(extents: RecipeExtent[], sector: number): RecipeExtent {
  let lo = 0;
  let hi = extents.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const e = extents[mid];
    if (e === undefined) break;
    if (sector < e.start) hi = mid - 1;
    else if (sector >= e.start + e.count) lo = mid + 1;
    else return e;
  }
  throw new Error(`No recipe extent covers sector ${sector}`);
}

export function createResolver(recipe: DiskRecipe, fetchers: DiskFetchers): DiskResolver {
  if (recipe.version !== 2) {
    throw new Error(`Unsupported recipe version ${String(recipe.version)}`);
  }
  const sectorSize = recipe.sector_size;
  const maxCacheEntries = fetchers.maxCacheEntries ?? 64;
  const readAheadChunks = fetchers.readAheadChunks ?? 0;
  const decompress = fetchers.decompressGzip ?? defaultDecompressGzip;
  const pcache = fetchers.persistentCache;

  const lru = new Map<string, Uint8Array>();
  const inflight = new Map<string, Promise<Uint8Array>>();

  /**
   * Loads a chunk once, through memory and persistent cache. The key is the
   * SHA-256 of the content, so another recipe never reads a stale entry.
   */
  function cached(sha256: string, load: () => Promise<Uint8Array>): Promise<Uint8Array> {
    const hit = lru.get(sha256);
    if (hit !== undefined) {
      lru.delete(sha256);
      lru.set(sha256, hit);
      return Promise.resolve(hit);
    }
    const running = inflight.get(sha256);
    if (running !== undefined) return running;
    const task = (async (): Promise<Uint8Array> => {
      try {
        const stored = await pcache?.get(sha256);
        const intact = stored !== undefined && (await sha256Hex(stored)) === sha256;
        const data = intact ? stored : await load();
        if (!intact) await pcache?.set(sha256, data);
        lru.set(sha256, data);
        for (const oldest of lru.keys()) {
          if (lru.size <= maxCacheEntries) break;
          lru.delete(oldest);
        }
        return data;
      } finally {
        inflight.delete(sha256);
      }
    })();
    inflight.set(sha256, task);
    return task;
  }

  function loadBaseChunk(id: number): Promise<Uint8Array> {
    const meta = recipe.base.chunks[id];
    if (meta === undefined) return Promise.reject(new Error(`Missing base chunk ${id}`));
    return cached(meta.raw_sha256, async () => {
      const comp = await fetchers.fetchBaseRange(meta.off, meta.comp_len, meta.comp_sha256);
      if ((await sha256Hex(comp)) !== meta.comp_sha256) {
        throw new Error(`Base chunk ${id}: compressed SHA-256 mismatch`);
      }
      const raw = await decompress(comp);
      if (raw.byteLength !== meta.raw_len || (await sha256Hex(raw)) !== meta.raw_sha256) {
        throw new Error(`Base chunk ${id}: content SHA-256 mismatch`);
      }
      return raw;
    });
  }

  function loadOtaChunk(id: number): Promise<Uint8Array> {
    const sha256 = recipe.ota.chunks[id];
    if (sha256 === undefined) return Promise.reject(new Error(`Missing OTA chunk ${id}`));
    return cached(sha256, () => fetchers.ota.readChunk(id));
  }

  async function copy(src: "base" | "ota", offset: number, out: Uint8Array): Promise<void> {
    const chunkBytes = src === "base" ? recipe.base.chunk_bytes : recipe.ota.chunk_bytes;
    const loadChunk = src === "base" ? loadBaseChunk : loadOtaChunk;
    const chunkCount = src === "base" ? recipe.base.chunks.length : recipe.ota.chunks.length;
    let done = 0;
    while (done < out.byteLength) {
      const id = Math.floor((offset + done) / chunkBytes);
      const inner = (offset + done) % chunkBytes;
      const chunk = await loadChunk(id);
      const part = chunk.subarray(inner, inner + out.byteLength - done);
      if (part.byteLength === 0) throw new Error(`${src} offset ${offset + done} is outside its chunk`);
      out.set(part, done);
      done += part.byteLength;
      for (let next = id + 1; next <= id + readAheadChunks && next < chunkCount; next++) {
        void loadChunk(next).catch(() => undefined);
      }
    }
  }

  return {
    size: recipe.disk_size,
    async read(offset, length) {
      if (offset < 0 || length < 0 || offset + length > recipe.disk_size) {
        throw new RangeError(`Disk read out of bounds: off=${offset} len=${length} size=${recipe.disk_size}`);
      }
      const out = new Uint8Array(length);
      let done = 0;
      while (done < length) {
        const pos = offset + done;
        const ext = findExtent(recipe.extents, Math.floor(pos / sectorSize));
        const inner = pos - ext.start * sectorSize;
        const take = Math.min(length - done, ext.count * sectorSize - inner);
        if (ext.src !== "zero") await copy(ext.src, ext.off + inner, out.subarray(done, done + take));
        done += take;
      }
      return out;
    },
  };
}
