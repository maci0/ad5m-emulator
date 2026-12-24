// Images made by our writer, by mtools and by random damage.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FatError, type FatRead, readFat32 } from "./fat32";
import { buildUsbStick, STICK_BYTES, StickError, type StickFile } from "./usb-stick";

const dir = mkdtempSync(join(tmpdir(), "fat32-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

/** Zeros after the end of what is there, as the emulator shows it. */
const over = (blob: Blob, size: number): FatRead => async (offset, length) => {
  if (offset < 0 || offset + length > size) throw new Error("outside of the image");
  const out = new Uint8Array(length);
  out.set(new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()));
  return out;
};
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8) * 7 + seed) & 255);
const file = (name: string, n: number, seed = 1): StickFile => ({ name, data: new Blob([bytes(n, seed)]), modified: new Date(2026, 11, 23, 14, 30, 8) });

async function contents(read: FatRead, size: number): Promise<Map<string, Uint8Array | null>> {
  const v = await readFat32(read, size);
  expect(v.damaged).toEqual([]);
  const all = new Map<string, Uint8Array | null>();
  for (const e of v.entries) {
    const parts: Uint8Array[] = [];
    if (!e.folder) await v.read(e, (d) => void parts.push(d));
    all.set(e.path, e.folder ? null : new Uint8Array(Buffer.concat(parts)));
  }
  return all;
}

describe("what the writer writes", () => {
  const files = [file("Würfel 立方体.gcode", 70_000), file("a.gx", 1, 2), file("empty", 0), file("in/deep/x.3mf", 5000, 3), file(`${"n".repeat(240)}.gcode`, 513, 4)];
  test.each([["as large as its files", undefined], ["of 8 GB", STICK_BYTES]])("on a stick %s", async (_name, size) => {
    const stick = buildUsbStick(files, new Date(), { ...(size !== undefined && { bytes: size }), folders: ["none/in it", "in"] });
    const all = await contents(over(stick.blob, stick.size), stick.size);
    expect([...all.keys()].sort()).toEqual([...files.map((f) => f.name), "in", "in/deep", "none", "none/in it"].sort());
    for (const f of files) expect(Buffer.from(all.get(f.name)!).equals(Buffer.from(await f.data.arrayBuffer()))).toBe(true);
    const { entries } = await readFat32(over(stick.blob, stick.size), stick.size);
    expect(entries.find((e) => e.path === "a.gx")!.modified).toEqual(new Date(2026, 11, 23, 14, 30, 8));
  });

  test("8 GB cost little and tell what is free", async () => {
    const empty = buildUsbStick([], new Date(), { bytes: STICK_BYTES });
    expect(empty.size).toBe(STICK_BYTES);
    expect(empty.blob.size).toBeLessThan(20e6);
    expect(empty.free).toBeGreaterThan(7.98e9);
    const one = buildUsbStick([file("a.gx", 4097)], new Date(), { bytes: STICK_BYTES });
    expect(empty.free - one.free).toBe(8192);
    expect(await contents(over(empty.blob, empty.size), empty.size)).toEqual(new Map());
    const large = { size: 3e9 } as Blob;
    expect(() => buildUsbStick(["a", "b", "c"].map((name) => ({ name, data: large })), new Date(), { bytes: STICK_BYTES })).toThrow(StickError);
  });
});

const missing = ["mkfs.fat", "mcopy", "mmd", "mdel", "fsck.fat"].filter((t) => !Bun.which(t));
const run = (...cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { env: { ...process.env, LC_ALL: "C.UTF-8", MTOOLS_SKIP_CHECK: "1" }, timeout: 120_000 });
  if (!p.success) throw new Error(`${cmd.join(" ")}: ${p.stdout}${p.stderr}`);
};

describe.skipIf(missing.length > 0)(`other writers${missing.length ? ` (needs ${missing.join(", ")})` : ""}`, () => {
  test("fsck.fat finds nothing on a stick of 8 GB", async () => {
    const stick = buildUsbStick([file("a.gcode", 9000), file("b/c.gx", 1)], new Date(), { bytes: STICK_BYTES, folders: ["d"] });
    const path = join(dir, "large.part");
    await Bun.write(path, stick.blob.slice(1024 * 1024));
    run("truncate", "-s", String(stick.size - 1024 * 1024), path);
    run("fsck.fat", "-n", path);
  });

  test("a volume without partitions, with holes, reused entries and 8.3 names", async () => {
    const path = join(dir, "m.img");
    run("mkfs.fat", "-C", "-F", "32", "-s", "1", path, "40000");
    const local = join(dir, "in");
    mkdirSync(local);
    const put = (name: string, n: number, seed: number) => {
      writeFileSync(join(local, "f"), bytes(n, seed));
      utimesSync(join(local, "f"), 1.79e9, 1.79e9);
      run("mcopy", "-o", "-i", path, join(local, "f"), `::${name}`);
    };
    run("mmd", "-i", path, "::Folder", "::Folder/sub");
    for (let i = 0; i < 12; i++) put(`part ${i}.gcode`, 9000, i);
    for (let i = 0; i < 12; i += 2) run("mdel", "-i", path, `::part ${i}.gcode`);
    // Falls into the holes, so its clusters are not in order.
    put("Folder/sub/large näme.gcode", 60_000, 77);
    put("SHORT.GX", 700, 5);
    put("lower.gx", 701, 6);
    const image = Bun.file(path);
    const all = await contents(over(image, image.size), image.size);
    expect([...all.keys()].sort()).toEqual(["Folder", "Folder/sub", "Folder/sub/large näme.gcode", "SHORT.GX", "lower.gx", ...[1, 3, 5, 7, 9, 11].map((i) => `part ${i}.gcode`)].sort());
    expect(Buffer.from(all.get("Folder/sub/large näme.gcode")!).equals(Buffer.from(bytes(60_000, 77)))).toBe(true);
    expect(Buffer.from(all.get("part 11.gcode")!).equals(Buffer.from(bytes(9000, 11)))).toBe(true);
    expect(all.get("lower.gx")!.length).toBe(701);
  });

  test("FAT16 and other content are refused", async () => {
    const path = join(dir, "16.img");
    run("mkfs.fat", "-C", "-F", "16", path, "40000");
    const image = new Blob([readFileSync(path)]);
    expect(readFat32(over(image, image.size), image.size)).rejects.toThrow(FatError);
    expect(readFat32(over(new Blob(), 1 << 20), 1 << 20)).rejects.toThrow(FatError);
    expect(readFat32(over(new Blob(), 0), 0)).rejects.toThrow(FatError);
  });
});

describe("damage", () => {
  const stick = buildUsbStick([file("a long name.gcode", 3000), file("b/c/d.gx", 2000, 2), file("e.gx", 0)], new Date(2026, 1, 1));
  const [part, reserved] = [1024 * 1024, 32 * 512];

  test("loops and chains that leave the stick end", async () => {
    const image = new Uint8Array(await stick.blob.slice(0, 3e6).arrayBuffer());
    const v = new DataView(image.buffer);
    // The root's only cluster leads to itself; its list has no end mark then.
    v.setUint32(part + reserved + 2 * 4, 2, true);
    const read = over(new Blob([image]), stick.size);
    const volume = await readFat32(read, stick.size);
    expect(volume.entries.length).toBeGreaterThan(0);
    // The first file's chain points to itself.
    const first = volume.entries.find((e) => e.path === "a long name.gcode")!;
    for (let c = 3; c < 20; c++) v.setUint32(part + reserved + c * 4, 0x0fffff00, true);
    const broken = await readFat32(over(new Blob([image]), stick.size), stick.size);
    const again = broken.entries.find((e) => e.path === first.path)!;
    expect(broken.read(again, () => {})).rejects.toThrow(FatError);
  });

  test("a folder or a file of 2 MiB is not taken for whole when it is not", async () => {
    const MIB2 = 2 * 1024 * 1024;
    /** The root is the content of a file, all deleted entries, which start at cluster 3. */
    const rootOf = async (length: number) => {
      const s = buildUsbStick([{ name: "a", data: new Blob([new Uint8Array(length).fill(0xe5)]) }]);
      const image = new Uint8Array(await s.blob.arrayBuffer());
      new DataView(image.buffer).setUint32(part + 44, 3, true);
      return readFat32(over(new Blob([image]), s.size), s.size);
    };
    expect((await rootOf(MIB2)).damaged).toEqual([]);
    expect((await rootOf(MIB2 + 512)).damaged).toEqual(["the top of the stick"]);

    const s = buildUsbStick([file("a.gx", MIB2)]);
    const image = new Uint8Array(await s.blob.arrayBuffer());
    new DataView(image.buffer).setUint32(part + reserved + 100 * 4, 0x0fffffff, true);
    const v = await readFat32(over(new Blob([image]), s.size), s.size);
    await expect(v.read(v.entries[0]!, () => {})).rejects.toThrow("shorter than its entry");
  });

  test("random bytes in the file system end soon, with an answer or a FatError", async () => {
    const good = new Uint8Array(await stick.blob.slice(0, 3e6).arrayBuffer());
    let seed = 12345;
    const random = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    // Boot sector, first sectors of the table, and the lists behind both tables.
    const lists = good.findIndex((_, i) => i > part + reserved && i % 512 === 0 && String.fromCharCode(...good.subarray(i, i + 9)) === "USB STICK");
    expect(lists).toBeGreaterThan(0);
    const places: [number, number][] = [[446, 64], [part, 90], [part + reserved, 200], [lists, 3000]];
    const image = good.slice();
    let answers = 0;
    for (let round = 0; round < 3000; round++) {
      image.set(good.subarray(0, 512), 0);
      image.set(good.subarray(part, lists + 4096), part);
      for (let n = 1 + random(6); n > 0; n--) {
        const [at, length] = places[random(places.length)]!;
        image[at + random(length)] = random(256);
      }
      let reads = 0;
      const read: FatRead = async (offset, length) => {
        if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length <= 0 || length > 2 ** 21 || offset + length > stick.size) throw new Error(`read ${offset} ${length}`);
        if (++reads > 20_000) throw new Error("no end");
        const out = new Uint8Array(length);
        if (offset < image.length) out.set(image.subarray(offset, offset + length));
        return out;
      };
      try {
        const v = await readFat32(read, stick.size);
        for (const e of v.entries) {
          expect(e.path).not.toMatch(/(^|\/)\.{0,2}(\/|$)/);
          if (!e.folder) await v.read(e, () => {});
        }
        answers++;
      } catch (e) {
        if (!(e instanceof FatError)) throw e;
      }
    }
    expect(answers).toBeGreaterThan(100);
  });
});
