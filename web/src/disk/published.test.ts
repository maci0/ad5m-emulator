// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from "bun:test";
import { timedOf } from "../vm/power-on";
import { machineBytes, type PublishedQemu } from "./published";

test("only published.ts takes the list into the page", async () => {
  // tools/local-site.config.ts puts the list of the release that runs in its place there, and nowhere else.
  const src = new URL("../", import.meta.url).pathname;
  const users: string[] = [];
  for await (const path of new Bun.Glob("**/*.ts").scan(src)) {
    if (path.endsWith(".test.ts")) continue;
    if (/\b(from|import)\s*\(?\s*["'`][^"'`]*published-packs\.json/.test(await Bun.file(src + path).text())) users.push(path);
  }
  expect(users).toEqual(["disk/published.ts"]);
});

test("the size of the emulator is known only of a published one", () => {
  const file = (size: number) => ({ size, sha256: "" });
  const none = { release: null, packs: [], sources: [] };
  expect(machineBytes(none)).toBeUndefined();
  expect(machineBytes({ ...none, qemu: { wasm: file(5_000_000), js: file(100_000), bootloader: file(65_536) } })).toBe(5_165_536);
});

test("an entry with transfer times has the type that the page expects", () => {
  // As TypeScript reads a JSON file: boolean, not true. The type check is the test.
  const read: Pick<PublishedQemu, "timed"> = { timed: true as boolean };
  expect(timedOf(read)).toBe(true);
});
