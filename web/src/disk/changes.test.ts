// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { DiskChanges, type Moment, StorageFull, type SyncFile } from './changes';

const SIZE = 64 * 1024;

type Step = { file: 0 | 1; at: number; data: Uint8Array } | { file: 0 | 1; size: number };

/** Two files whose every change is noted, so that they can be rebuilt as of any moment. */
class Files {
  readonly steps: Step[] = [];
  limit = Infinity;
  readonly content: [Uint8Array, Uint8Array];
  constructor(content: [Uint8Array, Uint8Array] = [new Uint8Array(), new Uint8Array()]) { this.content = content; }
  file(n: 0 | 1): SyncFile {
    return {
      read: (into, { at }) => {
        const part = this.content[n].subarray(at, at + into.length);
        into.set(part);
        return part.length;
      },
      write: (data, { at }) => {
        if (at + data.length > this.limit) throw new DOMException('full', 'QuotaExceededError');
        this.steps.push({ file: n, at, data: data.slice() });
        this.content[n] = put(this.content[n], at, data);
        return data.length;
      },
      getSize: () => this.content[n].length,
      truncate: size => { this.steps.push({ file: n, size }); this.content[n] = this.content[n].slice(0, size); },
      flush: () => {},
    };
  }
  open(): DiskChanges { return new DiskChanges(this.file(0), this.file(1), SIZE); }
}
function put(old: Uint8Array, at: number, data: Uint8Array): Uint8Array {
  if (at + data.length <= old.length) {
    old.set(data, at);
    return old;
  }
  const out = new Uint8Array(at + data.length);
  out.set(old);
  out.set(data, at);
  return out;
}

function random(seed: number): (n: number) => number {
  return n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
}
const BASE = Uint8Array.from({ length: SIZE }, (_, i) => (i * 7 + (i >> 9)) & 255);
const base = async (offset: number, length: number) => BASE.subarray(offset, offset + length);
const whole = (d: DiskChanges) => d.read(0, SIZE, base);

function randomWrite(r: (n: number) => number): { offset: number; data: Uint8Array; erase?: boolean } {
  const at = r(SIZE / 512);
  const n = 1 + r(Math.min(r(4) ? 4 : 24, SIZE / 512 - at));
  if (r(6) === 0) return { offset: at * 512, data: new Uint8Array(n * 512), erase: true };
  return { offset: at * 512, data: Uint8Array.from({ length: n * 512 }, () => r(256)) };
}
const apply = (d: DiskChanges, w: ReturnType<typeof randomWrite>) => {
  if (w.erase) d.erase(w.offset, w.data.length);
  else d.write(w.offset, w.data);
};

test('reads give what was written over the base, also after a new start', async () => {
  const r = random(1);
  const files = new Files();
  let disk = files.open();
  const model = BASE.slice();
  expect(await whole(disk)).toEqual(BASE);
  for (let i = 0; i < 400; i++) {
    const w = randomWrite(r);
    apply(disk, w);
    model.set(w.data, w.offset);
    if (i % 50 === 49) { disk.commit(); disk = files.open(); }
    const from = r(SIZE / 512) * 512;
    const length = Math.min(SIZE - from, 512 * (1 + r(40)));
    expect(await disk.read(from, length, base)).toEqual(model.slice(from, from + length));
  }
  expect(await whole(disk)).toEqual(model);
});

test('an end at any moment leaves the disk as it was between two writes', async () => {
  for (let seed = 1; seed <= 12; seed++) {
    const r = random(seed);
    const files = new Files();
    const disk = files.open();
    const model = BASE.slice();
    /** The disk after each write, and how many file steps had been made when it was acknowledged. */
    const states = [{ model: BASE.slice(), write: { offset: 0, data: new Uint8Array() as Uint8Array }, acked: files.steps.length }];
    for (let i = 0; i < 60; i++) {
      const w = randomWrite(r);
      apply(disk, w);
      if (r(5) === 0) disk.flush();
      model.set(w.data, w.offset);
      states.push({ model: model.slice(), write: w, acked: Infinity });
      if (r(3) === 0) {
        disk.commit();
        for (const s of states) if (s.acked === Infinity) s.acked = files.steps.length;
      }
      if (r(20) === 0) { disk.release(null); disk.pin(); }
    }
    for (let k = 0; k < 60; k++) {
      const cut = states[0]!.acked + r(files.steps.length - states[0]!.acked);
      const content: [Uint8Array, Uint8Array] = [new Uint8Array(), new Uint8Array()];
      files.steps.slice(0, cut + 1).forEach((s, i) => {
        if ('size' in s) content[s.file] = content[s.file].slice(0, s.size);
        // The last one is torn at a sector, or anywhere in the index.
        else content[s.file] = put(content[s.file], s.at, i < cut ? s.data : s.data.subarray(0, s.file ? r(s.data.length) : 512 * r(s.data.length / 512)));
      });
      const after = await whole(new Files(content).open());
      // Every sector is as after write n, or already as after write n + 1.
      const least = states.findLastIndex(s => s.acked <= cut);
      const fits = states.slice(least).some((s, i) => {
        const next = states[least + i + 1]?.model ?? s.model;
        for (let at = 0; at < SIZE; at += 512) {
          const got = Buffer.from(after.buffer, at, 512);
          if (!got.equals(s.model.subarray(at, at + 512)) && !got.equals(next.subarray(at, at + 512))) return false;
        }
        return true;
      });
      expect({ seed, cut, fits }).toEqual({ seed, cut, fits: true });
    }
  }
});

test('a pinned moment comes back whatever was written later', async () => {
  const r = random(5);
  const files = new Files();
  let disk = files.open();
  const some = (n: number) => { for (let i = 0; i < n; i++) { apply(disk, randomWrite(r)); if (i % 9 === 0) disk.flush(); } };
  some(40);
  const first = disk.pin();
  some(40);
  disk.pin();
  const kept = await whole(disk);
  const second: Moment = disk.pin();
  expect(disk.isLatest(second)).toBe(true);
  disk.release(second);
  expect(disk.has(first)).toBe(false);
  expect(disk.isLatest(second)).toBe(true);
  some(80);
  disk.commit();
  disk = files.open();
  expect(disk.isLatest(second)).toBe(false);
  expect(await whole(disk)).not.toEqual(kept);
  disk.returnTo(second);
  expect(await whole(disk)).toEqual(kept);
  disk = files.open();
  expect(await whole(disk)).toEqual(kept);
  expect(disk.has(first)).toBe(false);
  expect(disk.isLatest(second)).toBe(true);
  // Space of moments that are gone is used again.
  const before = disk.stored;
  for (let i = 0; i < 20; i++) { some(20); const m = disk.pin(); disk.release(m); }
  expect(disk.stored).toBeLessThan(Math.max(before, 3 * SIZE + 65536));
  expect(() => disk.returnTo(first)).toThrow('no longer has the disk as it was then');
});

test('a full storage loses nothing and goes on when there is room', async () => {
  const r = random(9);
  const files = new Files();
  const disk = files.open();
  const model = BASE.slice();
  files.limit = 20000;
  let refused = 0;
  for (let i = 0; i < 100; i++) {
    const w = randomWrite(r);
    try {
      apply(disk, w);
      disk.commit();
    } catch (e) {
      expect(e).toBeInstanceOf(StorageFull);
      refused++;
      files.limit += 30000;
      apply(disk, w);
      disk.commit();
    }
    model.set(w.data, w.offset);
  }
  expect(refused).toBeGreaterThan(0);
  expect(await whole(files.open())).toEqual(model);
});

test('a damaged index is refused or read up to the damage, never more', async () => {
  const r = random(3);
  const files = new Files();
  const disk = files.open();
  for (let i = 0; i < 30; i++) { const w = randomWrite(r); disk.write(w.offset, w.data); disk.commit(); }
  for (let i = 0; i < 300; i++) {
    const index = files.content[1].slice();
    index[r(index.length)]! ^= 1 << r(8);
    try {
      await whole(new Files([files.content[0].slice(), index]).open());
    } catch (e) {
      expect((e as Error).message).toMatch(/damaged|another version/);
    }
  }
});

test('a computer that lost its power with the end of the data not written goes back to an earlier write', async () => {
  const files = new Files();
  const disk = files.open();
  disk.write(0, new Uint8Array(4096).fill(1));
  disk.flush();
  const before = await whole(disk);
  const length = files.content[0].length;
  disk.write(8192, new Uint8Array(4096).fill(2));
  disk.commit();
  // The index has reached the medium, the end of the data has not.
  files.content[0] = files.content[0].slice(0, length + 2048);
  const after = files.open();
  expect(await whole(after)).toEqual(before);
  after.write(8192, new Uint8Array(4096).fill(3));
  after.commit();
  expect((await whole(files.open())).subarray(8192, 12288)).toEqual(new Uint8Array(4096).fill(3));
});

test('erased space reads as zeros, needs no room and gives its slots back', async () => {
  const size = 16 * 2 ** 20;
  const files = new Files();
  const open = () => new DiskChanges(files.file(0), files.file(1), size);
  const ones: (offset: number, length: number) => Promise<Uint8Array> = async (_, length) => new Uint8Array(length).fill(1);
  let disk = open();
  const block = new Uint8Array(2 ** 20).fill(7);
  for (let at = 0; at < 8; at++) disk.write(at * 2 ** 20, block);
  disk.flush();
  const kept = disk.pin();
  disk.erase(512, size - 1024);
  disk.erase(512, size - 1024);
  const index = files.content[1].length;
  disk.erase(4096, 2 ** 20);
  expect(files.content[1].length).toBe(index);
  const check = async (d: DiskChanges) => {
    const all = await d.read(0, size, ones);
    expect([all[0], all[511], all[size - 512]]).toEqual([7, 7, 1]);
    expect(all.subarray(512, size - 512).every((b) => b === 0)).toBe(true);
  };
  await check(disk);
  disk = open();
  await check(disk);
  disk.write(3 * 2 ** 20 + 512, block.subarray(0, 512));
  const near = await disk.read(3 * 2 ** 20, 1536, ones);
  expect([near[0], near[512], near[1024]]).toEqual([0, 7, 0]);
  expect(disk.isLatest(kept)).toBe(false);
  disk.release(null);
  // The 8 MiB of slots are free again: as much can be written without more room.
  const before = files.content[0].length;
  for (let at = 8; at < 15; at++) disk.write(at * 2 ** 20, block);
  disk.commit();
  expect(files.content[0].length).toBe(before);
  disk = open();
  expect((await disk.read(8 * 2 ** 20, 2 ** 20, ones)).every((b) => b === 7)).toBe(true);
});

test('clean reads return the base buffer without copying', async () => {
  const files = new Files();
  const disk = files.open();
  const fresh = new Uint8Array(4096).fill(42);
  const got = await disk.read(0, 4096, async () => fresh);
  expect(got).toBe(fresh);
  expect((await disk.read(0, 0, async () => fresh)).length).toBe(0);
  disk.write(512, new Uint8Array(512).fill(9));
  const mixed = await disk.read(0, 4096, async () => fresh);
  expect(mixed).not.toBe(fresh);
  expect([mixed[0], mixed[512], mixed[1024]]).toEqual([42, 9, 42]);
  expect(fresh[512]).toBe(42);
});
