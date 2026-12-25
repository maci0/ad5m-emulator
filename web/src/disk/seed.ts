// Random numbers for the first start of a printer: one sector of its disk,
// outside all partitions, which the base system reads and then replaces
// (docs/base-pack.md, "Random seed"). Without it the kernel waits for its pool.
// A seed is as secret as the keys that the printer makes: never log one.
// SPDX-License-Identifier: GPL-2.0-or-later

export const SEED_SECTOR = 73720;
export const SEED_BYTES = 32;
const SECTOR = 512;
const NAME = "AD5M-RANDOM-SEED";

/** 64 hex digits. */
export type Seed = string;
export const isSeed = (v: unknown): v is Seed => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

export const newSeed = (): Seed => [...crypto.getRandomValues(new Uint8Array(SEED_BYTES))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Whether the base system of this disk reads the sector. Every other disk stays as it is. */
export const takesSeed = (disk: { kind: string; recipe?: { seed?: unknown } }): boolean => disk.kind === "recipe" && disk.recipe?.seed === SEED_SECTOR;

export function seedSector(seed: Seed): Uint8Array {
  // Without the seed: the message can reach a log.
  if (!isSeed(seed)) throw new Error("Not a seed of 32 bytes");
  const out = new Uint8Array(SECTOR);
  out.set(new TextEncoder().encode(NAME));
  for (let i = 0; i < SEED_BYTES; i++) out[NAME.length + i] = parseInt(seed.slice(2 * i, 2 * i + 2), 16);
  return out;
}

type Read = (offset: number, length: number) => Promise<Uint8Array>;

/** The disk with this seed in its sector. */
export function withSeed(read: Read, seed: Seed): Read {
  const sector = seedSector(seed);
  const at = SEED_SECTOR * SECTOR;
  return async (offset, length) => {
    const data = await read(offset, length);
    const from = Math.max(offset, at);
    const to = Math.min(offset + data.length, at + SECTOR);
    if (from >= to) return data;
    // The source may keep what it returned.
    const out = data.slice();
    out.set(sector.subarray(from - at, to - at), from - offset);
    return out;
  };
}
