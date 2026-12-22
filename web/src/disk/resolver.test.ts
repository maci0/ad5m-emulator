import { describe, expect, test } from "bun:test";
import { sha256Hex } from "./ota-source";
import { createResolver, type DiskRecipe, type PersistentChunkCache } from "./resolver";

async function gzipBytes(raw: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

describe("createResolver", () => {
  test("reassembles sector extents, with OTA tails, base chunks and randomised reads", async () => {
    const S = 512;
    // Two OTA chunks of 4 KiB. A 700-byte file at 512 and a 5,000-byte file at
    // 1,536, both zero-padded to a sector as tar does.
    const ota = new Uint8Array(8192);
    for (let i = 0; i < 700; i++) ota[512 + i] = (i * 7 + 1) & 0xff;
    for (let i = 0; i < 5000; i++) ota[1536 + i] = (i * 11 + (i >> 8) + 1) & 0xff;
    // Three base chunks, the last one short; extents cross chunk borders.
    const base = Uint8Array.from({ length: S * 9 }, (_, i) => (i * 13 + (i >> 7) + 3) & 0xff);
    const chunkBytes = S * 4;

    const extents: DiskRecipe["extents"] = [
      { start: 0, count: 3, src: "base", off: 0 },
      { start: 3, count: 2, src: "ota", off: 512 }, // 700 bytes
      { start: 5, count: 6, src: "zero", off: 0 },
      { start: 11, count: 10, src: "ota", off: 1536 }, // 5,000 bytes, crosses OTA chunks
      { start: 21, count: 6, src: "zero", off: 0 },
      { start: 27, count: 6, src: "base", off: S * 3 },
    ];
    const expected = new Uint8Array(S * 33);
    for (const e of extents) {
      const src = e.src === "ota" ? ota : base;
      if (e.src !== "zero") expected.set(src.subarray(e.off, e.off + e.count * S), e.start * S);
    }

    const packed: Uint8Array[] = [];
    const chunks: DiskRecipe["base"]["chunks"] = [];
    let packSize = 0;
    for (let i = 0; i < base.length; i += chunkBytes) {
      const raw = base.slice(i, i + chunkBytes);
      const comp = await gzipBytes(raw);
      chunks.push({
        id: chunks.length,
        off: packSize,
        comp_len: comp.length,
        raw_len: raw.length,
        raw_sha256: await sha256Hex(raw),
        comp_sha256: await sha256Hex(comp),
      });
      packed.push(comp);
      packSize += comp.length;
    }
    const pack = new Uint8Array(await new Blob(packed.map((p) => new Uint8Array(p))).arrayBuffer());
    const recipe: DiskRecipe = {
      version: 2,
      sector_size: S,
      disk_size: expected.length,
      local_only: false,
      ota: {
        size: ota.length,
        sha256: await sha256Hex(ota),
        chunk_bytes: 4096,
        chunks: [await sha256Hex(ota.subarray(0, 4096)), await sha256Hex(ota.subarray(4096))],
        sources: [],
      },
      base: { compression: "gzip", chunk_bytes: chunkBytes, pack_size: packSize, chunks },
      extents,
    };

    const backing = new Map<string, Uint8Array>();
    const persistentCache: PersistentChunkCache = {
      async get(key) {
        return backing.get(key);
      },
      async set(key, data) {
        backing.set(key, data);
      },
    };
    let otaReads = 0;
    const open = () =>
      createResolver(recipe, {
        persistentCache,
        ota: {
          async readChunk(i) {
            otaReads++;
            return ota.slice(i * 4096, (i + 1) * 4096);
          },
        },
        async fetchBaseRange(off, len) {
          return pack.slice(off, off + len);
        },
      });

    const resolver = open();
    expect(await resolver.read(0, expected.length)).toEqual(expected);
    expect(otaReads).toBe(2);

    let seed = 42;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (let i = 0; i < 200; i++) {
      const off = next() % expected.length;
      const len = Math.min(1 + (next() % 5000), expected.length - off);
      expect(await resolver.read(off, len)).toEqual(expected.slice(off, off + len));
    }
    expect(otaReads).toBe(2);

    // A new session reads the persistent cache, except for a damaged entry.
    const first = recipe.ota.chunks[0] ?? "";
    backing.set(first, new Uint8Array(4096));
    expect(await open().read(0, expected.length)).toEqual(expected);
    expect(otaReads).toBe(3);
  });

  test("rejects a recipe of another version", () => {
    const old = { version: 1 } as unknown as DiskRecipe;
    const fetchers = { ota: { readChunk: async () => new Uint8Array() }, fetchBaseRange: async () => new Uint8Array() };
    expect(() => createResolver(old, fetchers)).toThrow("Unsupported recipe version 1");
  });
});
