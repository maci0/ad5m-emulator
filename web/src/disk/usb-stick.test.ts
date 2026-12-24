// Builds stick images from generated files and lets dosfstools, mtools and
// sfdisk judge them.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUsbStick, StickError, stickName, type StickFile } from "./usb-stick";

const dir = mkdtempSync(join(tmpdir(), "usb-stick-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

const missing = ["fsck.fat", "mcopy", "mdir", "sfdisk"].filter((tool) => !Bun.which(tool));
const PART = 1024 * 1024;

function run(...cmd: string[]): string {
  const p = Bun.spawnSync(cmd, { env: { ...process.env, LC_ALL: "C.UTF-8", TZ: process.env["TZ"] ?? "" }, timeout: 120_000 });
  if (!p.success) throw new Error(`${cmd.join(" ")}: exit ${p.exitCode}\n${p.stdout}${p.stderr}`);
  return p.stdout.toString();
}

/** Different in every sector, so that a wrong cluster shows. */
function pattern(size: number, seed: number): Uint8Array<ArrayBuffer> {
  const words = new Uint32Array(Math.ceil(size / 4));
  for (let i = 0; i < words.length; i++) words[i] = Math.imul(i + 1, 2654435761) ^ seed;
  return new Uint8Array(words.buffer, 0, size);
}
const file = (name: string, size: number, seed = 1): StickFile =>
  ({ name, data: new Blob([pattern(size, seed)]), modified: new Date(2026, 11, 23, 14, 30, 8) });

let count = 0;
async function check(files: readonly StickFile[]) {
  const stick = buildUsbStick(files, new Date(2026, 11, 23, 15, 0, 0));
  const path = join(dir, `${count}.img`);
  const part = join(dir, `${count}.part`);
  const out = join(dir, `${count++}.out`);
  await Bun.write(path, stick.blob);
  await Bun.write(part, stick.blob.slice(PART));
  // -n changes nothing; any inconsistency gives a nonzero exit status.
  const fsck = run("fsck.fat", "-n", "-v", part);
  mkdirSync(out);
  run("mcopy", "-s", "-n", "-m", "-i", `${path}@@1M`, "::*", out);
  return { ...stick, path, out, fsck };
}

describe.skipIf(missing.length > 0)(`stick image${missing.length ? ` (needs ${missing.join(", ")})` : ""}`, () => {
  test("holds the files, byte for byte, with their names and times", async () => {
    const files = [
      file("Cube PLA.gx", 134_662), file("löwe-测试.gcode", 70_000, 2), file("plate_1.gcode.3mf", 512, 3),
      file("empty.gcode", 0), file("x.gx", 1, 4), file("exactly thirteen long.gcode", 513, 5),
    ];
    const s = await check(files);
    expect(s.names).toEqual(files.map((f) => f.name));
    expect(readdirSync(s.out).sort()).toEqual(files.map((f) => f.name).sort());
    for (const f of files) {
      expect(readFileSync(join(s.out, f.name)).equals(Buffer.from(await f.data.arrayBuffer()))).toBe(true);
    }
    expect(run("mdir", "-i", `${s.path}@@1M`, "::")).toContain("2026-12-23  14:30");
    expect(s.fsck).toContain("32 bit entries");
    expect(s.size % 512).toBe(0);
  });

  test("has one FAT32 partition that ends with the image", async () => {
    const s = await check([file("a.gx", 10)]);
    const { partitiontable: t } = JSON.parse(run("sfdisk", "-J", s.path)) as
      { partitiontable: { label: string; partitions: { start: number; size: number; type: string }[] } };
    expect(t.label).toBe("dos");
    expect(t.partitions.map((p) => ({ start: p.start, size: p.size, type: p.type })))
      .toEqual([{ start: 2048, size: s.size / 512 - 2048, type: "c" }]);
  });

  test("a directory of several clusters", async () => {
    const files = Array.from({ length: 120 }, (_, i) => file(`part ${"n".repeat(60)} ${i}.gcode`, i * 37, i));
    const s = await check(files);
    expect(readdirSync(s.out).length).toBe(120);
    expect(readFileSync(join(s.out, s.names[119] ?? "")).equals(Buffer.from(pattern(119 * 37, 119)))).toBe(true);
  });

  test("names that differ in case only stay apart", async () => {
    const s = await check([file("a.gx", 5, 1), file("A.GX", 6, 2), file("a.gx", 7, 3), file("sub", 1), file("SUB/a.gx", 8, 4)]);
    expect(s.names).toEqual(["a.gx", "A (2).GX", "a (3).gx", "sub", "SUB (2)/a.gx"]);
    expect(readFileSync(join(s.out, "a (3).gx")).length).toBe(7);
    expect(readFileSync(join(s.out, "SUB (2)/a.gx")).length).toBe(8);
  });

  test("folders keep their place, their case and their files", async () => {
    const files = [
      file("flashforge_init.sh", 700), file("live/bin/run", 1500, 2), file("live/bin/a b.txt", 3, 3),
      file("live/readme", 0), file("Live/BIN/other", 9, 4), file("deep/1/2/3/4.dat", 5000, 5),
      ...Array.from({ length: 60 }, (_, i) => file(`many/file with a long name ${i}`, i, i)),
    ];
    const s = await check(files);
    expect(s.names.slice(0, 6)).toEqual([
      "flashforge_init.sh", "live/bin/run", "live/bin/a b.txt", "live/readme", "live/bin/other", "deep/1/2/3/4.dat"]);
    for (const [i, f] of files.entries()) {
      expect(readFileSync(join(s.out, s.names[i] ?? "")).equals(Buffer.from(await f.data.arrayBuffer()))).toBe(true);
    }
    expect(s.fsck).not.toContain("Dirty");
  });

  test("a large print moves to 4 KiB clusters", async () => {
    const s = await check([file("big.gcode", 250 * 1024 * 1024)]);
    expect(s.fsck).toContain("4096 bytes per cluster");
    expect(readFileSync(join(s.out, "big.gcode")).equals(Buffer.from(pattern(250 * 1024 * 1024, 1)))).toBe(true);
  }, 300_000);
});

describe("names", () => {
  test("lose what FAT forbids", () => {
    expect(stickName("prints\\a:b?.GX")).toBe("prints_a_b_.GX");
    expect(stickName(" box .gcode")).toBe("box .gcode");
    expect(stickName("README")).toBe("README");
    expect(stickName(".profile")).toBe(".profile");
    expect(stickName("a\ud800b.gx")).toBe("a_b.gx");
  });
  test("are cut to 255 bytes and keep their extension", () => {
    const name = stickName(`${"测".repeat(200)}.gcode`);
    expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255);
    expect(name.endsWith(".gcode")).toBe(true);
  });
  test("two long names with the same start stay apart", () => {
    const long = `${"n".repeat(300)}.gcode`;
    const { names } = buildUsbStick([file(long, 1), file(long, 1), file(long, 1)]);
    expect(new Set(names).size).toBe(3);
  });
  test("that FAT tells apart are not one", () => {
    const names = ["Straße.gx", "Strasse.gx", "kapı.gx", "kapi.gx"];
    expect(buildUsbStick(names.map((n) => file(n, 1))).names).toEqual(names);
    expect(buildUsbStick([file("Größe.gx", 1), file("GRÖßE.GX", 1)]).names).toEqual(["Größe.gx", "GRÖßE (2).GX"]);
  });
  test("stay as they are the second time", () => {
    const name = stickName("a.\ufeff .");
    expect(name).toBe("a");
    expect(stickName(name)).toBe(name);
  });
  test("never leave the stick", () => {
    expect(buildUsbStick([file("/../a/./../b.txt", 1)]).names).toEqual(["a/b.txt"]);
  });
  test.each(["", " ", "..."])("%p is refused", (name) => {
    expect(() => stickName(name)).toThrow(StickError);
    expect(() => buildUsbStick([file(name, 1)])).toThrow(StickError);
  });
});

test("no files and files FAT32 cannot hold are refused", () => {
  // 20 entries for each file, 65,536 for a folder, two of them for "." and "..".
  const many = (n: number) => Array.from({ length: n }, (_, i) => file(`in/${"n".repeat(240)}${i + 1000}`, 0));
  expect(buildUsbStick(many(3276)).names.length).toBe(3276);
  expect(() => buildUsbStick(many(3277))).toThrow("Too many files for one folder");
  expect(() => buildUsbStick([])).toThrow(StickError);
  const huge = { size: 2 ** 32 } as Blob;
  expect(() => buildUsbStick([{ name: "a.gx", data: huge }])).toThrow("4 GB");
});
