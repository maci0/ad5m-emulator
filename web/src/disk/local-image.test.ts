// Opens generated images with the printer's partition table. No real image.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, openSync, closeSync, ftruncateSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { LocalImageError, openLocalImage, PARTITION_NAMES, planLocalImage, removeStaleCopies, type LocalStorageAccess } from "./local-image";
import { REAL, REAL_DISK, SECTOR, SMALL, SMALL_DISK, small, table } from "./test-image";

const blob = (d: Uint8Array) => new Blob([new Uint8Array(d)]);

/** An in-memory origin private file system with a quota. */
function fakeAccess(quota: number, failAt = Infinity) {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const held = new Set<string>();
  let written = 0;
  const dir = {
    keys: async function* () { yield* [...files.keys()]; },
    removeEntry: async (name: string) => {
      if (!files.delete(name)) throw new DOMException("gone", "NotFoundError");
    },
    getFileHandle: async (name: string) => {
      files.set(name, new Uint8Array(0));
      let draft = new Uint8Array(0);
      const resize = (n: number) => {
        const next = new Uint8Array(n);
        next.set(draft.subarray(0, n));
        draft = next;
      };
      return {
        getFile: async () => new Blob([files.get(name)!]),
        createWritable: async () => ({
          write: async ({ position, data }: { position: number; data: Uint8Array }) => {
            written += data.length;
            if (written > failAt) throw new DOMException("full", "QuotaExceededError");
            if (draft.length < position + data.length) resize(position + data.length);
            draft.set(data, position);
          },
          truncate: async (n: number) => resize(n),
          close: async () => void files.set(name, draft),
          abort: async () => {},
        }),
      };
    },
  };
  const access = {
    storage: {
      estimate: async () => ({ quota, usage: 0 }),
      getDirectory: async () => ({ getDirectoryHandle: async () => dir }),
    },
    locks: {
      request: async (name: string, _: unknown, run: (lock: object | null) => unknown) => {
        if (held.has(name)) return run(null);
        held.add(name);
        try { return await run({}); } finally { held.delete(name); }
      },
    },
  };
  return { files, held, written: () => written, access: access as unknown as LocalStorageAccess };
}

async function refusal(file: Blob, access = fakeAccess(1e9).access): Promise<LocalImageError> {
  const error = await openLocalImage(file, { access }).then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(LocalImageError);
  return error as LocalImageError;
}

const text = async (disk: { read(o: number, n: number): Promise<Uint8Array> }, at: number, n: number) =>
  Buffer.from(await disk.read(at, n)).toString("latin1");

const work = mkdtempSync(join(tmpdir(), "ad5m-own-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** Sparse file with the real partition table. */
function sparse(name: string, size: number) {
  const path = join(work, name);
  const fd = openSync(path, "w");
  ftruncateSync(fd, size);
  writeSync(fd, table(REAL, REAL_DISK), 0, undefined, 0);
  writeSync(fd, "rootfs-marker", REAL[5]! * SECTOR);
  if (size >= REAL[7]! * SECTOR) writeSync(fd, "end", REAL[7]! * SECTOR - 3);
  closeSync(fd);
  return Bun.file(path);
}

describe("raw images", () => {
  test("full size: reads ranges anywhere", async () => {
    const disk = await openLocalImage(sparse("full.img", 7_818_182_656));
    expect(disk.size).toBe(7_818_182_656);
    expect(disk.blob.size).toBe(disk.size);
    expect(await text(disk, REAL[5]! * SECTOR, 13)).toBe("rootfs-marker");
    expect(await text(disk, REAL[7]! * SECTOR - 3, 3)).toBe("end");
    expect(disk.read(disk.size - 1, 2)).rejects.toThrow(RangeError);
    expect(disk.read(-1, 2)).rejects.toThrow(RangeError);
  });

  test("a dump that ends after the last partition reads as zeros up to the full size", async () => {
    const used = REAL[7]! * SECTOR;
    const disk = await openLocalImage(sparse("short.img", used));
    expect(disk.size).toBe(7_818_182_656);
    expect(disk.blob.size).toBe(used);
    expect(await text(disk, used - 3, 5)).toBe("end\0\0");
    expect(await disk.read(used + 512, 1024)).toEqual(new Uint8Array(1024));
  });

  test("one sector less is refused", async () => {
    const e = await refusal(sparse("cut.img", REAL[7]! * SECTOR - SECTOR));
    expect(e.code).toBe("too-short");
    expect(e.message).toContain("incomplete");
  });
});

describe("refusals", () => {
  const at = (offset: number, bytes: string | number[], size = 40_000) => {
    const d = Buffer.alloc(size);
    d.set(typeof bytes === "string" ? Buffer.from(bytes, "latin1") : bytes, offset);
    return blob(d);
  };

  test("other files get a reason that fits them", async () => {
    expect((await refusal(new Blob([]))).code).toBe("not-an-image");
    expect((await refusal(at(0, "PK\x03\x04"))).message).toContain("Unpack it");
    expect((await refusal(at(257, "ustar"))).message).toContain("firmware update");
    expect((await refusal(blob(gzipSync(Buffer.from(await at(257, "ustar").arrayBuffer()))))).message).toContain("firmware update");
    expect((await refusal(at(1080, [0x53, 0xef]))).message).toContain("one partition");
    expect((await refusal(at(0, "hello"))).message).toContain("No partition table");
  });

  test("wrong names, a changed table and an impossible disk size", async () => {
    const swapped = [...PARTITION_NAMES];
    [swapped[1], swapped[2]] = [swapped[2]!, swapped[1]!];
    const e = await refusal(blob(small(undefined, swapped)));
    expect(e.code).toBe("wrong-partitions");
    expect((await refusal(blob(small(undefined, PARTITION_NAMES.slice(0, 6))))).code).toBe("wrong-partitions");
    const secret = await refusal(blob(small(undefined, [...PARTITION_NAMES.slice(0, 6), "my-secret"])));
    expect(secret.message).not.toContain("my-secret");
    for (const offset of [SECTOR + 40, 2 * SECTOR + 60]) {
      const d = Buffer.from(small());
      d[offset]! ^= 1;
      expect((await refusal(blob(d))).code).toBe("damaged");
    }
    expect((await refusal(blob(table(SMALL, 2 ** 25)))).message).toContain("17.2 GB");
    const overlapping = [...SMALL];
    overlapping[3] = 2064;
    expect((await refusal(blob(table(overlapping, SMALL_DISK)))).code).toBe("damaged");
  });

  test("a file that disappears gives a reason, not its name", async () => {
    const file = { size: 1e6, slice: () => ({ arrayBuffer: () => Promise.reject(new Error("/home/x/secret.img")) }) };
    const e = await refusal(file as unknown as Blob);
    expect(e.code).toBe("unreadable");
    expect(e.message).not.toContain("secret");
  });
});

describe(".gz images", () => {
  test("unpacks to the same disk, skips zeros, and close deletes the copy", async () => {
    for (const sectors of [SMALL_DISK, SMALL[7]!]) {
      const fake = fakeAccess(1e9);
      const packed = blob(gzipSync(small(sectors)));
      const seen: [number, number][] = [];
      const disk = await openLocalImage(packed, { access: fake.access, onProgress: (d, t) => seen.push([d, t]) });
      expect(disk.size).toBe(SMALL_DISK * SECTOR);
      expect(disk.blob.size).toBe(sectors * SECTOR);
      expect(Buffer.from(await disk.read(0, disk.size)).equals(small())).toBe(true);
      expect(fake.written()).toBeLessThan(disk.blob.size);
      expect(seen.at(-1)).toEqual([packed.size, packed.size]);
      expect([fake.files.size, fake.held.size]).toEqual([1, 1]);
      await disk.close();
      await disk.close();
      expect([fake.files.size, fake.held.size]).toEqual([0, 0]);
    }
  });

  test("short space is refused before anything is written, with both amounts", async () => {
    const fake = fakeAccess(9 << 20);
    const e = await refusal(blob(gzipSync(small())), fake.access);
    expect(e.code).toBe("no-space");
    expect(e.message).toContain("choose the raw image");
    expect([fake.written(), fake.files.size]).toEqual([0, 0]);
  });

  test("a quota error, a damaged or cut file and an abort leave nothing behind", async () => {
    const packed = gzipSync(small());
    const full = fakeAccess(1e9, 5 << 20);
    expect((await refusal(blob(packed), full.access)).code).toBe("no-space");
    const damaged = Buffer.from(packed);
    damaged[packed.length - 6]! ^= 1; // the CRC in the trailer
    const fake = fakeAccess(1e9);
    expect((await refusal(blob(damaged), fake.access)).code).toBe("damaged");
    expect((await refusal(blob(packed.subarray(0, -9)), fake.access)).code).toBe("damaged");
    expect((await refusal(blob(gzipSync(small(SMALL[7]! - 1))), fake.access)).code).toBe("too-short");
    const stop = new AbortController();
    const opened = openLocalImage(blob(packed), { access: fake.access, signal: stop.signal, onProgress: () => stop.abort() });
    expect(opened).rejects.toThrow("abort");
    await opened.catch(() => {});
    for (const f of [full, fake]) expect([f.files.size, f.held.size]).toEqual([0, 0]);
  });

  test("the plan names the space and stores nothing", async () => {
    const fake = fakeAccess(1e9);
    expect(await planLocalImage(blob(gzipSync(small())), { access: fake.access })).toEqual({ needed: SMALL_DISK * SECTOR, free: 1e9 });
    expect(await planLocalImage(blob(small()))).toBeNull();
    expect(planLocalImage(blob(gzipSync(small())), { access: fakeAccess(5).access })).rejects.toThrow("only 0.0 GB");
    expect(planLocalImage(blob(small(4096)))).rejects.toThrow("incomplete");
    expect([fake.written(), fake.files.size]).toEqual([0, 0]);
  });

  test("a browser without private storage gives a reason", async () => {
    const { access } = fakeAccess(1e9);
    const closed = { ...access, storage: { ...access.storage, getDirectory: () => Promise.reject(new DOMException("no", "SecurityError")) } };
    expect((await refusal(blob(gzipSync(small())), closed)).code).toBe("unsupported");
  });

  test("a wrong image is refused before it is stored", async () => {
    const fake = fakeAccess(1e9);
    expect((await refusal(blob(gzipSync(small(undefined, ["a"]))), fake.access)).code).toBe("wrong-partitions");
    expect(fake.written()).toBe(0);
  });

  test("copies of closed pages are deleted, a copy in use stays", async () => {
    const fake = fakeAccess(1e9);
    const disk = await openLocalImage(blob(gzipSync(small())), { access: fake.access });
    fake.files.set("stale", new Uint8Array(4));
    await removeStaleCopies(fake.access);
    expect([fake.files.size, fake.files.has("stale")]).toEqual([1, false]);
    await disk.close();
  });
});

test("nothing is logged or sent", async () => {
  const spies = [
    ...(["log", "info", "warn", "error", "debug"] as const).map((k) => spyOn(console, k)),
    spyOn(globalThis, "fetch"),
  ];
  const disk = await openLocalImage(blob(gzipSync(small())), { access: fakeAccess(1e9).access });
  await disk.read(0, 4096);
  await refusal(blob(small(undefined, ["a"])));
  for (const spy of spies) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});
