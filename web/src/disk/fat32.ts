// Reads the files of a FAT32 volume, for example of a USB stick after the
// printer has written to it. Every byte can come from the guest: numbers are
// checked before use, and work and memory are bounded.
// Layout: Microsoft FAT32 File System Specification 1.03.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MAX_FOLDER, MAX_STICK, nameKey } from "./usb-stick";

export type FatRead = (offset: number, length: number) => Promise<Uint8Array>;
export interface FatEntry {
  /** Path with slashes. Untrusted text. */
  path: string;
  folder: boolean;
  size: number;
  modified: Date;
}
export interface FatVolume {
  entries: readonly FatEntry[];
  /** Entries that could not be read, as text for the visitor. */
  damaged: readonly string[];
  /** Calls `take` with the content, in order. Throws FatError if the volume ends the file early. */
  read(file: FatEntry, take: (data: Uint8Array) => Promise<void> | void): Promise<void>;
}

/** Not a FAT32 volume, or a damaged one. The message is for the visitor. */
export class FatError extends Error {
  override name = "FatError";
}

const SECTOR = 512;
const ENTRY = 32;
/** More than MAX_STICK, for what the printer adds to a full stick. */
const MAX_ENTRIES = 2 * MAX_STICK;
const MAX_DEPTH = 32;
/** At once in memory while a file is read. */
const PIECE = 1024 * 1024;
const FAT_PAGE = 64 * 1024;
const FAT_PAGES = 64;

const ATTR = { hidden: 0x02, volume: 0x08, folder: 0x10, longName: 0x0f } as const;
const u16 = (b: Uint8Array, at: number) => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const u32 = (b: Uint8Array, at: number) => (u16(b, at) | (u16(b, at + 2) << 16)) >>> 0;

interface Shape { start: number; clusterBytes: number; clusters: number; fat: number; data: number; root: number }

/** The volume at `start`, or null if there is none that this can read. */
function shapeOf(b: Uint8Array, start: number, size: number): Shape | null {
  const [sectorBytes, clusterSectors, reserved, fats] = [u16(b, 11), b[13] ?? 0, u16(b, 14), b[16] ?? 0];
  if (u16(b, 510) !== 0xaa55 || sectorBytes !== SECTOR || reserved === 0 || (fats !== 1 && fats !== 2)) return null;
  if (clusterSectors === 0 || (clusterSectors & (clusterSectors - 1)) !== 0) return null;
  // FAT12 and FAT16 have a root of fixed size and a 16-bit table size.
  if (u16(b, 17) !== 0 || u16(b, 22) !== 0) return null;
  const [sectors, fatSectors, root] = [u32(b, 32), u32(b, 36), u32(b, 44)];
  const dataStart = reserved + fats * fatSectors;
  if (fatSectors === 0 || sectors <= dataStart || start + sectors * SECTOR > size) return null;
  const clusters = Math.min(Math.floor((sectors - dataStart) / clusterSectors), fatSectors * (SECTOR / 4) - 2);
  if (root < 2 || root >= clusters + 2) return null;
  return { start, clusterBytes: clusterSectors * SECTOR, clusters, fat: start + reserved * SECTOR, data: start + dataStart * SECTOR, root };
}

/** The first FAT32 volume of an image: in a partition, or the image as a whole. */
async function find(read: FatRead, size: number): Promise<Shape> {
  if (size >= SECTOR) {
    const first = await read(0, SECTOR);
    const whole = shapeOf(first, 0, size);
    if (whole) return whole;
    if (u16(first, 510) === 0xaa55) {
      for (let at = 446; at < 510; at += 16) {
        const start = u32(first, at + 8) * SECTOR;
        if (start === 0 || start + SECTOR > size) continue;
        const shape = shapeOf(await read(start, SECTOR), start, size);
        if (shape) return shape;
      }
    }
  }
  throw new FatError("No FAT32 file system");
}

function dateOf(date: number, time: number): Date {
  const d = new Date(1980 + (date >> 9), Math.max(0, ((date >> 5) & 15) - 1), Math.max(1, date & 31), time >> 11, (time >> 5) & 63, (time & 31) * 2);
  return d;
}

const NAME_AT = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];

function checksum(b: Uint8Array, at: number): number {
  let sum = 0;
  for (let i = 0; i < 11; i++) sum = (((sum & 1) << 7) + (sum >> 1) + (b[at + i] ?? 0)) & 0xff;
  return sum;
}

function shortName(b: Uint8Array, at: number): string {
  const lower = b[at + 12] ?? 0;
  // The code page is not known; other bytes show as a sign for that.
  const text = (from: number, to: number) => Array.from(b.subarray(at + from, at + to), (c, i) => {
    const real = from === 0 && i === 0 && c === 0x05 ? 0xe5 : c;
    return real >= 0x20 && real < 0x7f ? String.fromCharCode(real) : "\ufffd";
  }).join("").trimEnd();
  const [stem, ext] = [text(0, 8), text(8, 11)];
  const name = lower & 0x08 ? stem.toLowerCase() : stem;
  return ext === "" ? name : `${name}.${lower & 0x10 ? ext.toLowerCase() : ext}`;
}

/** A name that can be part of a path. */
const usable = (name: string) => name !== "" && name !== "." && name !== ".." && !/[\u0000-\u001f/\\]/.test(name);

export async function readFat32(read: FatRead, size: number): Promise<FatVolume> {
  const v = await find(read, size);
  const pages = new Map<number, Uint8Array>();
  const next = async (cluster: number): Promise<number> => {
    const n = Math.floor((cluster * 4) / FAT_PAGE);
    let page = pages.get(n);
    if (!page) {
      const at = v.fat + n * FAT_PAGE;
      page = await read(at, Math.min(FAT_PAGE, v.data - at));
      const oldest = pages.size >= FAT_PAGES ? pages.keys().next().value : undefined;
      if (oldest !== undefined) pages.delete(oldest);
      pages.set(n, page);
    }
    return u32(page, (cluster * 4) % FAT_PAGE) & 0x0fffffff;
  };
  const valid = (cluster: number) => cluster >= 2 && cluster < v.clusters + 2;

  /** Runs of clusters that lie one after another: for the `bytes` of a file, or all of a folder. */
  async function* runs(first: number, bytes: number | null): AsyncGenerator<{ at: number; length: number }> {
    let left = bytes ?? MAX_FOLDER;
    let cluster = first;
    // A chain longer than the volume is a loop.
    for (let count = 0; left > 0;) {
      if (!valid(cluster) || count > v.clusters) throw new FatError("a chain of clusters is broken");
      const start = cluster;
      let length = 0;
      let following: number;
      do {
        length += v.clusterBytes;
        count++;
        following = await next(cluster);
        if (following !== cluster + 1 || length >= Math.min(left, PIECE)) break;
        cluster = following;
      } while (count <= v.clusters);
      yield { at: v.data + (start - 2) * v.clusterBytes, length: Math.min(length, left) };
      left -= length;
      if (following >= 0x0ffffff8) {
        if (left > 0 && bytes !== null) throw new FatError("a file is shorter than its entry says");
        return;
      }
      cluster = following;
    }
    if (bytes === null) throw new FatError("a folder is longer than FAT32 allows");
  }

  const entries: FatEntry[] = [];
  const damaged: string[] = [];
  const firsts = new Map<FatEntry, number>();
  /** Folders seen, by first cluster: one that holds itself is read once. */
  const seen = new Set<number>([v.root]);
  const waiting: { path: string; cluster: number; depth: number }[] = [{ path: "", cluster: v.root, depth: 0 }];

  for (let folder = waiting.shift(); folder; folder = waiting.shift()) {
    let long: { parts: string[]; left: number; sum: number } | null = null;
    const names = new Set<string>();
    let done = false;
    try {
      for await (const { at, length } of runs(folder.cluster, null)) {
        const list = await read(at, length);
        for (let e = 0; e + ENTRY <= list.length && !done; e += ENTRY) {
          const first = list[e] ?? 0;
          if (first === 0) { done = true; break; }
          if (first === 0xe5) { long = null; continue; }
          const attr = list[e + 11] ?? 0;
          if ((attr & 0x3f) === ATTR.longName) {
            const n = first & 0x1f;
            if (first & 0x40) long = n >= 1 && n <= 20 ? { parts: [], left: n, sum: list[e + 13] ?? 0 } : null;
            if (!long || long.left !== n || long.sum !== list[e + 13]) { long = null; continue; }
            const units = NAME_AT.map((o) => u16(list, e + o));
            const end = units.indexOf(0);
            long.parts.unshift(String.fromCharCode(...(end < 0 ? units : units.slice(0, end))));
            long.left--;
            continue;
          }
          const whole: string | null = long && long.left === 0 && long.sum === checksum(list, e) ? long.parts.join("") : null;
          long = null;
          if (attr & ATTR.volume) continue;
          const name = whole !== null && usable(whole) ? whole : shortName(list, e);
          if (name === "." || name === "..") continue;
          const path = `${folder.path}${name}`;
          if (!usable(name) || names.has(nameKey(name))) { damaged.push(path); continue; }
          names.add(nameKey(name));
          if (entries.length >= MAX_ENTRIES) throw new FatError(`more than ${MAX_ENTRIES} files`);
          const cluster = ((u16(list, e + 20) << 16) | u16(list, e + 26)) >>> 0;
          const isFolder = (attr & ATTR.folder) !== 0;
          const entry: FatEntry = {
            path, folder: isFolder, size: isFolder ? 0 : u32(list, e + 28), modified: dateOf(u16(list, e + 24), u16(list, e + 22)),
          };
          entries.push(entry);
          firsts.set(entry, cluster);
          if (!isFolder) continue;
          if (!valid(cluster) || seen.has(cluster) || folder.depth >= MAX_DEPTH) { damaged.push(path); continue; }
          seen.add(cluster);
          waiting.push({ path: `${path}/`, cluster, depth: folder.depth + 1 });
        }
        if (done) break;
      }
    } catch (e) {
      if (!(e instanceof FatError)) throw e;
      damaged.push(folder.path === "" ? "the top of the stick" : folder.path);
      if (entries.length >= MAX_ENTRIES) break;
    }
  }

  return {
    entries, damaged,
    async read(file, take) {
      const first = firsts.get(file);
      if (first === undefined || file.folder) throw new FatError("Not a file of this stick");
      if (file.size > v.clusters * v.clusterBytes) throw new FatError(`${file.path} is damaged`);
      for await (const { at, length } of runs(first, file.size)) await take(await read(at, length));
    },
  };
}
