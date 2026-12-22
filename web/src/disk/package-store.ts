// Keeps chunks of the official package between visits, in the Cache API. The
// key is the chunk's SHA-256, so versions share equal chunks and a partial
// download continues where it stopped. The store does not check content: write
// only verified chunks, and verify again after reading.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Methods may reject, for example when the quota is used up. */
export interface PackageStore {
  /** SHA-256 of every stored chunk. */
  list(): Promise<string[]>;
  get(sha256: string): Promise<Uint8Array | null>;
  put(sha256: string, data: Uint8Array): Promise<void>;
  remove(sha256: readonly string[]): Promise<void>;
}

// Other projects can share the origin (github.io), so the name is specific.
const CACHE = "ad5m-emulator-firmware";
const keyUrl = (sha256: string): string => new URL(`/ad5m-emulator-firmware/${sha256}`, location.origin).href;

/** Null if this browser or window keeps nothing. */
export async function openPackageStore(): Promise<PackageStore | null> {
  let cache: Cache;
  try {
    cache = await caches.open(CACHE);
    await cache.keys(); // some private windows open a cache but refuse to use it
  } catch {
    return null;
  }
  return {
    async list() {
      return (await cache.keys()).map((request) => request.url.slice(request.url.lastIndexOf("/") + 1));
    },
    async get(sha256) {
      const found = await cache.match(keyUrl(sha256));
      return found ? new Uint8Array(await found.arrayBuffer()) : null;
    },
    put: (sha256, data) => cache.put(keyUrl(sha256), new Response(new Uint8Array(data))),
    async remove(sha256) {
      await Promise.all(sha256.map((one) => cache.delete(keyUrl(one))));
    },
  };
}
