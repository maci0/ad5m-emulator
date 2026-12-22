// Builds the image of a USB stick from files the visitor drops: an MBR with one
// FAT32 partition. Only the file system's own sectors are generated; the result
// is a Blob that refers to the files, so large prints are not copied to memory.
// Layout: Microsoft FAT32 File System Specification 1.03.
// SPDX-License-Identifier: GPL-2.0-or-later

export const STICK_EXTENSIONS = [".gx", ".gcode", ".3mf"] as const;

export interface StickFile { name: string; data: Blob; modified?: Date }
export interface StickImage {
  blob: Blob;
  size: number;
  /** Names on the stick, in the order of the input. */
  names: string[];
}

/** The input cannot be put on a stick. The message is for the visitor. */
export class StickError extends Error {
  override name = "StickError";
}

const SECTOR = 512;
const PART_START = 2048; // sectors, as fdisk and Windows align it
const RESERVED = 32;
const FATS = 2;
const FAT32_LBA = 0x0c;
const END_OF_CHAIN = 0x0fffffff;
/** Below this number of clusters a driver takes the volume for FAT16. */
const MIN_CLUSTERS = 65525;
const MAX_FILE = 0xffffffff;
const ROOT_CLUSTER = 2;
const ENTRY = 32;
/** The volume has room for what the printer may write next to the files. */
const SPARE_BYTES = 16 * 1024 * 1024;

const ATTR_VOLUME = 0x08;
const ATTR_ARCHIVE = 0x20;
const ATTR_LONG_NAME = 0x0f;

/** The name on the stick: no path, no characters that FAT forbids. */
export function stickName(name: string): string {
  const base = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1);
  const clean = base.replace(/[\u0000-\u001f\u007f"*:<>?|\p{Surrogate}]/gu, "_").trim().replace(/[. ]+$/, "");
  const ext = STICK_EXTENSIONS.find((e) => clean.toLowerCase().endsWith(e));
  if (!ext || clean.length === ext.length) {
    throw new StickError(`${base || "This file"} is not a ${STICK_EXTENSIONS.join(", ")} file`);
  }
  // 255 UTF-16 units is the limit of FAT, 255 UTF-8 bytes that of Linux.
  let stem = clean.slice(0, -ext.length);
  const utf8 = new TextEncoder();
  while (utf8.encode(stem).length + ext.length > 255) stem = Array.from(stem).slice(0, -1).join("");
  return stem + clean.slice(-ext.length);
}

/** FAT compares names without case; a second "a.gx" becomes "a (2).gx". */
function uniqueNames(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    const dot = name.lastIndexOf(".");
    let unique = name;
    for (let n = 2; taken.has(unique.toUpperCase()); n++) {
      const tail = ` (${n})${name.slice(dot)}`;
      unique = stickName(name.slice(0, dot) + tail);
      // Shortening took the number off again.
      if (!unique.endsWith(tail)) unique = Array.from(name.slice(0, dot)).slice(0, 50).join("") + tail;
    }
    taken.add(unique.toUpperCase());
    return unique;
  });
}

/** A numbered 8.3 name. Every entry also has a long name, which is what is shown. */
function shortName(name: string, index: number): Uint8Array {
  const ascii = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const dot = name.lastIndexOf(".");
  const tail = `~${index + 1}`;
  const stem = (ascii(name.slice(0, dot)) || "FILE").slice(0, 8 - tail.length) + tail;
  return new TextEncoder().encode(stem.padEnd(8) + ascii(name.slice(dot + 1)).slice(0, 3).padEnd(3));
}

function shortNameChecksum(short: Uint8Array): number {
  let sum = 0;
  for (const c of short) sum = (((sum & 1) << 7) + (sum >> 1) + c) & 0xff;
  return sum;
}

/** Local time, as FAT stores it. The range is 1980 to 2107. */
function dosTime(d: Date): { date: number; time: number } {
  const year = d.getFullYear();
  if (!(year >= 1980 && year <= 2107)) return { date: (1 << 5) | 1, time: 0 };
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  };
}

function directoryEntry(
  short: Uint8Array, attr: number, cluster: number, size: number, modified: Date,
): Uint8Array {
  const bytes = new Uint8Array(ENTRY);
  const v = new DataView(bytes.buffer);
  const { date, time } = dosTime(modified);
  bytes.set(short);
  v.setUint8(11, attr);
  v.setUint16(14, time, true);
  v.setUint16(16, date, true);
  v.setUint16(18, date, true);
  v.setUint16(20, cluster >>> 16, true);
  v.setUint16(22, time, true);
  v.setUint16(24, date, true);
  v.setUint16(26, cluster & 0xffff, true);
  v.setUint32(28, size, true);
  return bytes;
}

/** The long name entries of a file, last part first, as they stand on disk. */
function longNameEntries(name: string, checksum: number): Uint8Array[] {
  const PER_ENTRY = 13;
  const at = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
  const count = Math.ceil(name.length / PER_ENTRY);
  const out: Uint8Array[] = [];
  for (let n = count; n >= 1; n--) {
    const bytes = new Uint8Array(ENTRY);
    const v = new DataView(bytes.buffer);
    v.setUint8(0, n | (n === count ? 0x40 : 0));
    v.setUint8(11, ATTR_LONG_NAME);
    v.setUint8(13, checksum);
    at.forEach((offset, i) => {
      const c = (n - 1) * PER_ENTRY + i;
      v.setUint16(offset, c < name.length ? name.charCodeAt(c) : c === name.length ? 0 : 0xffff, true);
    });
    out.push(bytes);
  }
  return out;
}

interface Geometry { clusterSectors: number; clusters: number; fatSectors: number; dataStart: number; sectors: number }

/** Sizes in sectors, dataStart relative to the partition. */
function geometry(bytesNeeded: (clusterBytes: number) => number): Geometry {
  // Sizes of the specification's table: 512 bytes up to 260 MB, 4 KiB up to 8 GB.
  for (const clusterSectors of [1, 8, 16, 32, 64]) {
    const clusterBytes = clusterSectors * SECTOR;
    const clusters = Math.max(MIN_CLUSTERS + 11, Math.ceil(bytesNeeded(clusterBytes) / clusterBytes));
    const limit = clusterSectors === 1 ? 260 * 2048 : 8 * 2 ** 21 * (clusterSectors / 8);
    const fatSectors = Math.ceil(((clusters + 2) * 4) / SECTOR);
    const dataStart = RESERVED + FATS * fatSectors;
    const sectors = dataStart + clusters * clusterSectors;
    if (sectors <= limit) return { clusterSectors, clusters, fatSectors, dataStart, sectors };
  }
  throw new StickError("These files are too large for one USB stick");
}

function bootSector(g: Geometry, serial: number): Uint8Array {
  const s = new Uint8Array(SECTOR);
  const v = new DataView(s.buffer);
  s.set([0xeb, 0x58, 0x90]);
  s.set(new TextEncoder().encode("MSWIN4.1"), 3);
  v.setUint16(11, SECTOR, true);
  v.setUint8(13, g.clusterSectors);
  v.setUint16(14, RESERVED, true);
  v.setUint8(16, FATS);
  v.setUint8(21, 0xf8); // fixed medium
  v.setUint16(24, 63, true);
  v.setUint16(26, 255, true);
  v.setUint32(28, PART_START, true);
  v.setUint32(32, g.sectors, true);
  v.setUint32(36, g.fatSectors, true);
  v.setUint32(44, ROOT_CLUSTER, true);
  v.setUint16(48, 1, true); // FSInfo
  v.setUint16(50, 6, true); // backup of this sector
  v.setUint8(64, 0x80);
  v.setUint8(66, 0x29);
  v.setUint32(67, serial, true);
  s.set(new TextEncoder().encode("USB STICK  FAT32   "), 71);
  v.setUint16(510, 0xaa55, true);
  return s;
}

function infoSector(free: number, next: number): Uint8Array {
  const s = new Uint8Array(SECTOR);
  const v = new DataView(s.buffer);
  v.setUint32(0, 0x41615252, true);
  v.setUint32(484, 0x61417272, true);
  v.setUint32(488, free, true);
  v.setUint32(492, next, true);
  v.setUint32(508, 0xaa550000, true);
  return s;
}

function partitionTable(g: Geometry, serial: number): Uint8Array {
  const s = new Uint8Array(SECTOR);
  const v = new DataView(s.buffer);
  v.setUint32(440, serial, true);
  // CHS fields hold their maximum: only the LBA fields count.
  s.set([0x00, 0xfe, 0xff, 0xff, FAT32_LBA, 0xfe, 0xff, 0xff], 446);
  v.setUint32(454, PART_START, true);
  v.setUint32(458, g.sectors, true);
  v.setUint16(510, 0xaa55, true);
  return s;
}

/**
 * Build the stick. Throws StickError for a file the printer does not list, a
 * file of 4 GiB or more, and for no files at all.
 */
export function buildUsbStick(files: readonly StickFile[], now = new Date()): StickImage {
  if (files.length === 0) throw new StickError("No files for the USB stick");
  const names = uniqueNames(files.map((f) => stickName(f.name)));
  for (const [i, f] of files.entries()) {
    if (f.data.size > MAX_FILE) throw new StickError(`${names[i]} is larger than 4 GB, the limit of FAT32`);
  }

  // The directory's length does not depend on where the files start.
  const dirBytes = ENTRY * names.reduce((n, name) => n + Math.ceil(name.length / 13) + 1, 1);
  const chainLength = (bytes: number, clusterBytes: number) => Math.ceil(bytes / clusterBytes);
  const g = geometry((clusterBytes) => {
    const used = files.reduce((n, f) => n + chainLength(f.data.size, clusterBytes), chainLength(dirBytes, clusterBytes));
    return used * clusterBytes + SPARE_BYTES;
  });
  const clusterBytes = g.clusterSectors * SECTOR;

  const fat = new Uint8Array(g.fatSectors * SECTOR);
  const fatView = new DataView(fat.buffer);
  fatView.setUint32(0, 0x0ffffff8, true);
  fatView.setUint32(4, END_OF_CHAIN, true);
  let next = ROOT_CLUSTER;
  const allocate = (bytes: number): number => {
    const count = chainLength(bytes, clusterBytes);
    if (count === 0) return 0; // an empty file has no cluster
    const first = next;
    for (; next < first + count - 1; next++) fatView.setUint32(next * 4, next + 1, true);
    fatView.setUint32(next++ * 4, END_OF_CHAIN, true);
    return first;
  };

  const dir = new Uint8Array(chainLength(dirBytes, clusterBytes) * clusterBytes);
  allocate(dirBytes);
  let at = 0;
  const append = (entry: Uint8Array) => { dir.set(entry, at); at += ENTRY; };
  append(directoryEntry(new TextEncoder().encode("USB STICK  "), ATTR_VOLUME, 0, 0, now));

  const contents: BlobPart[] = [];
  for (const [i, f] of files.entries()) {
    const name = names[i] ?? "";
    const short = shortName(name, i);
    const first = allocate(f.data.size);
    for (const e of longNameEntries(name, shortNameChecksum(short))) append(e);
    append(directoryEntry(short, ATTR_ARCHIVE, first, f.data.size, f.modified ?? now));
    contents.push(f.data, new Uint8Array((clusterBytes - (f.data.size % clusterBytes)) % clusterBytes));
  }

  const serial = (Math.floor(now.getTime() / 1000) ^ (files.length << 24)) >>> 0;
  const boot = bootSector(g, serial);
  const info = infoSector(g.clusters - (next - ROOT_CLUSTER), next);
  const reserved = new Uint8Array(RESERVED * SECTOR);
  for (const copy of [0, 6]) {
    reserved.set(boot, copy * SECTOR);
    reserved.set(info, (copy + 1) * SECTOR);
    reserved[(copy + 3) * SECTOR - 2] = 0x55;
    reserved[(copy + 3) * SECTOR - 1] = 0xaa;
  }

  const freeBytes = (g.clusters - (next - ROOT_CLUSTER)) * clusterBytes;
  const mbr = new Uint8Array(PART_START * SECTOR);
  mbr.set(partitionTable(g, serial));
  const blob = new Blob([
    mbr, reserved, ...Array.from({ length: FATS }, () => fat), dir, ...contents, new Uint8Array(freeBytes),
  ]);
  const size = (PART_START + g.sectors) * SECTOR;
  if (blob.size !== size) throw new Error(`The stick image has ${blob.size} bytes instead of ${size}`);
  return { blob, size, names };
}
