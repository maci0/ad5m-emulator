// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from "bun:test";
import { openDisk } from "../vm/disk-source";
import { isSeed, newSeed, SEED_SECTOR, seedSector, takesSeed, withSeed } from "./seed";

const SEED = "00112233445566778899aabbccddeeff".repeat(2);
const AT = SEED_SECTOR * 512;

test("the sector holds the name, the 32 bytes and zeros", () => {
  const s = seedSector(SEED);
  expect(AT).toBe(37_744_640);
  expect(s.length).toBe(512);
  expect(new TextDecoder().decode(s.subarray(0, 16))).toBe("AD5M-RANDOM-SEED");
  expect(Buffer.from(s.subarray(16, 48)).toString("hex")).toBe(SEED);
  expect(s.subarray(48).every((b) => b === 0)).toBe(true);
  for (const bad of ["", SEED.slice(2), `${SEED}00`, SEED.toUpperCase().replace("00", "0G")]) expect(() => seedSector(bad)).toThrow("Not a seed");
});

test("two new seeds differ", () => {
  const [a, b] = [newSeed(), newSeed()];
  expect(isSeed(a) && isSeed(b) && a !== b).toBe(true);
});

test("a read gets the seed in its place and nothing else changed", async () => {
  const all = Uint8Array.from({ length: 4096 }, (_, i) => i % 251);
  const start = AT - 1024;
  const plain = (offset: number, length: number) => Promise.resolve(all.subarray(offset - start, offset - start + length));
  const before = all.slice();
  const want = all.slice();
  want.set(seedSector(SEED), 1024);
  const read = withSeed(plain, SEED);
  for (const [from, length] of [[0, 4096], [0, 1024], [512, 1024], [1024, 512], [1030, 20], [1536, 512], [1500, 100]] as const) {
    expect(await read(start + from, length)).toEqual(want.slice(from, from + length));
  }
  expect(all).toEqual(before);
});

test("a disk is opened with its seed, and without one as it is", async () => {
  const blob = new Blob([new Uint8Array(AT + 1024)]);
  const seeded = await (await openDisk({ kind: "blob", blob, seed: SEED })).read(AT, 512);
  expect(seeded).toEqual(seedSector(SEED));
  expect((await (await openDisk({ kind: "blob", blob })).read(AT, 512)).every((b) => b === 0)).toBe(true);
});

test("only a recipe that names the sector takes a seed", () => {
  expect(takesSeed({ kind: "recipe", recipe: { seed: SEED_SECTOR } })).toBe(true);
  for (const recipe of [{}, { seed: 1 }, { seed: true }, { seed: String(SEED_SECTOR) }]) expect(takesSeed({ kind: "recipe", recipe })).toBe(false);
  expect(takesSeed({ kind: "blob" })).toBe(false);
});
