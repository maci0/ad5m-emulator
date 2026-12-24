// Builds the image of a USB stick from files and folders: an MBR with one
// FAT32 partition. Only the file system's own sectors are generated; the result
// is a Blob that refers to the files, so large prints are not copied to memory.
// A stick of a given size ends in free space that the Blob leaves out.
// Layout: Microsoft FAT32 File System Specification 1.03.
// SPDX-License-Identifier: GPL-2.0-or-later

/** `name` may be a path with slashes, "folder/a.txt". */
export interface StickFile { name: string; data: Blob; modified?: Date }
/** The content of a stick. After the end of the blob it is zeros up to `size`. */
export interface UsbImage { blob: Blob; size: number }

export interface StickImage extends UsbImage {
  /** Bytes that files can still take. */
  free: number;
  /** Paths on the stick, in the order of the input. */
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
const ATTR_DIRECTORY = 0x10;
const ATTR_ARCHIVE = 0x20;
const ATTR_LONG_NAME = 0x0f;

/** What a stick sold as 8 GB has. */
export const STICK_BYTES = 8_004_304_896;

export interface StickOptions {
  /** Size of the whole stick. Without it the stick is as large as its files need. */
  bytes?: number;
  /** Folders that exist even without files, as paths. */
  folders?: readonly string[];
}

/** FAT's limit of a folder's list. Linux and fsck.fat do not go beyond it. */
export const MAX_FOLDER = 2 * 1024 * 1024;
/** Files and folders that a visitor can put on a stick: readFat32() reads them all again. */
export const MAX_STICK = 20_000;

/**
 * Two names that give the same are one name on the stick. Letter by letter, as FAT compares: "ß" is not "SS", and the
 * Turkish "ı" is not "I".
 */
export const nameKey = (name: string): string => Array.from(name, (c) => {
  const upper = c.toUpperCase();
  return upper.length === c.length && upper.toLowerCase() === c.toLowerCase() ? upper : c;
}).join("");

/** One name on the stick: no path, no characters that FAT forbids. */
export function stickName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f"*:<>?|/\\\p{Surrogate}]/gu, "_").trim().replace(/[.\s]+$/, "");
  if (!clean) throw new StickError(`${name ? `"${name}"` : "An empty name"} cannot be used on a USB stick`);
  const { stem, ext } = split(clean);
  return fit(stem, ext);
}

/** The extension starts at the last dot. ".profile" has none. */
function split(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? { stem: name.slice(0, dot), ext: name.slice(dot) } : { stem: name, ext: "" };
}

/** 255 UTF-16 units is the limit of FAT, 255 UTF-8 bytes that of Linux. */
function fit(stem: string, tail: string): string {
  const bytes = (t: string) => new TextEncoder().encode(t).length;
  if (bytes(tail) > 100) return fit(stem + tail, "");
  while (bytes(stem + tail) > 255) stem = Array.from(stem).slice(0, -1).join("");
  return stem + tail;
}

/** FAT compares names without case; a second "a.gx" becomes "a (2).gx". */
function freeName(name: string, taken: ReadonlySet<string>): string {
  const { stem, ext } = split(name);
  let unique = name;
  for (let n = 2; taken.has(nameKey(unique)); n++) unique = fit(stem, ` (${n})${ext}`);
  return unique;
}

interface Folder {
  parent: Folder | null;
  /** Names of all entries, by nameKey(). */
  taken: Set<string>;
  folders: Map<string, Folder>;
  entries: ({ name: string; folder: Folder } | { name: string; file: StickFile })[];
  cluster: number;
}

const newFolder = (parent: Folder | null): Folder =>
  ({ parent, taken: new Set(), folders: new Map(), entries: [], cluster: 0 });

const partsOf = (path: string): string[] => path.split("/").filter((p) => p !== "" && p !== "." && p !== "..").map(stickName);

/** The folder at `parts`, made where it is missing, and its path on the stick. */
function dig(root: Folder, parts: readonly string[]): { at: Folder; path: string[] } {
  let at = root;
  const path: string[] = [];
  for (const part of parts) {
    let folder = at.folders.get(nameKey(part));
    if (!folder) {
      const name = freeName(part, at.taken);
      folder = newFolder(at);
      at.taken.add(nameKey(name));
      at.folders.set(nameKey(part), folder);
      at.entries.push({ name, folder });
    }
    path.push(at.entries.find((e) => "folder" in e && e.folder === folder)?.name ?? part);
    at = folder;
  }
  return { at, path };
}

/** Sorts the files into folders. Returns the path of each on the stick. */
function plant(root: Folder, files: readonly StickFile[]): string[] {
  return files.map((file) => {
    const parts = partsOf(file.name);
    const last = parts.pop();
    if (last === undefined) throw new StickError(`"${file.name}" cannot be used on a USB stick`);
    const { at, path } = dig(root, parts);
    const name = freeName(last, at.taken);
    at.taken.add(nameKey(name));
    at.entries.push({ name, file });
    return [...path, name].join("/");
  });
}

/** Bytes of a folder's list: long and short entries, label or "." and "..". */
function listBytes(folder: Folder): number {
  return ENTRY * folder.entries.reduce((n, e) => n + Math.ceil(e.name.length / 13) + 1, folder.parent ? 2 : 1);
}

/** All folders, each before those in it. */
function allFolders(root: Folder): Folder[] {
  const list = [root];
  for (const folder of list) list.push(...folder.folders.values());
  return list;
}

/** A numbered 8.3 name. Every entry also has a long name, which is what is shown. */
function shortName(name: string, index: number): Uint8Array {
  const ascii = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const { stem, ext } = split(name);
  const tail = `~${index + 1}`;
  const base = (ascii(stem) || "FILE").slice(0, 8 - tail.length) + tail;
  return new TextEncoder().encode(base.padEnd(8) + ascii(ext).slice(0, 3).padEnd(3));
}

function shortNameChecksum(short: Uint8Array): number {
  let sum = 0;
  for (const c of short) sum = (((sum & 1) << 7) + (sum >> 1) + c) & 0xff;
  return sum;
}

/** Local time in steps of 2 s, as FAT stores it. The range is 1980 to 2107. */
export function dosTime(d: Date): { date: number; time: number } {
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

/** Of a stick with `sectors` in its partition. */
function fixedGeometry(sectors: number): Geometry {
  const clusterSectors = sectors <= 260 * 2048 ? 1 : [8, 16, 32, 64].find((n) => sectors <= 8 * 2 ** 21 * (n / 8));
  if (clusterSectors === undefined) throw new StickError("A stick of this size is not possible");
  // Entries for all sectors after the reserved ones: at most a few too many.
  const fatSectors = Math.ceil((sectors - RESERVED) / (clusterSectors * (SECTOR / 4) + FATS));
  const dataStart = RESERVED + FATS * fatSectors;
  const clusters = Math.min(Math.floor((sectors - dataStart) / clusterSectors), fatSectors * (SECTOR / 4) - 2);
  if (clusters < MIN_CLUSTERS) throw new StickError("A stick of this size is too small for FAT32");
  return { clusterSectors, clusters, fatSectors, dataStart, sectors };
}

const ZEROS_BYTES = 1024 * 1024;
/** Refers to one piece of zeros again and again. */
function zeros(bytes: number): Blob {
  const piece = new Blob([new Uint8Array(Math.min(ZEROS_BYTES, bytes))]);
  const whole = Math.floor(bytes / ZEROS_BYTES);
  return new Blob([...Array.from({ length: whole }, () => piece), ...(bytes % ZEROS_BYTES ? [piece.slice(0, bytes % ZEROS_BYTES)] : [])]);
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
 * Build the stick. Throws StickError for a name that cannot be kept, a file of
 * 4 GiB or more, for more files in a folder than FAT32 takes, and for no files at all on a stick without a size.
 */
export function buildUsbStick(files: readonly StickFile[], now = new Date(), { bytes, folders: empty = [] }: StickOptions = {}): StickImage {
  if (files.length === 0 && bytes === undefined) throw new StickError("No files for the USB stick");
  const root = newFolder(null);
  for (const path of empty) dig(root, partsOf(path));
  const names = plant(root, files);
  for (const [i, f] of files.entries()) {
    if (f.data.size > MAX_FILE) throw new StickError(`${names[i]} is larger than 4 GB, the limit of FAT32`);
  }

  // The length of a list does not depend on where the files start.
  const folders = allFolders(root);
  if (folders.some((f) => listBytes(f) > MAX_FOLDER)) throw new StickError("Too many files for one folder of a USB stick. Put them into several folders");
  const sizes = [...folders.map(listBytes), ...files.map((f) => f.data.size)];
  const chainLength = (bytes: number, clusterBytes: number) => Math.ceil(bytes / clusterBytes);
  const needed = (clusterBytes: number) => sizes.reduce((n, bytes) => n + chainLength(bytes, clusterBytes), 0);
  const g = bytes === undefined ? geometry((clusterBytes) => needed(clusterBytes) * clusterBytes + SPARE_BYTES)
    : fixedGeometry(Math.floor(bytes / SECTOR) - PART_START);
  const clusterBytes = g.clusterSectors * SECTOR;
  const used = needed(clusterBytes);
  if (used > g.clusters) throw new StickError(`The files do not fit on the stick: they need ${Math.ceil(((used - g.clusters) * clusterBytes) / 1e6)} MB more`);

  // The part of the table that is in use. The rest is zeros.
  const fat = new Uint8Array(Math.ceil(((used + ROOT_CLUSTER) * 4) / SECTOR) * SECTOR);
  const unusedFat = zeros(g.fatSectors * SECTOR - fat.length);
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

  // Clusters are handed out in the order of the parts of the image.
  for (const folder of folders) folder.cluster = allocate(listBytes(folder));
  const padding = (bytes: number) => new Uint8Array((clusterBytes - (bytes % clusterBytes)) % clusterBytes);
  const contents: BlobPart[] = [];
  const lists: BlobPart[] = [];
  for (const folder of folders) {
    const list = new Uint8Array(chainLength(listBytes(folder), clusterBytes) * clusterBytes);
    let at = 0;
    const append = (entry: Uint8Array) => { list.set(entry, at); at += ENTRY; };
    const plain = (name: string) => new TextEncoder().encode(name.padEnd(11));
    if (folder.parent) {
      // The root is cluster 0 in "..".
      const up = folder.parent === root ? 0 : folder.parent.cluster;
      append(directoryEntry(plain("."), ATTR_DIRECTORY, folder.cluster, 0, now));
      append(directoryEntry(plain(".."), ATTR_DIRECTORY, up, 0, now));
    } else {
      append(directoryEntry(plain("USB STICK"), ATTR_VOLUME, 0, 0, now));
    }
    for (const [i, e] of folder.entries.entries()) {
      const short = shortName(e.name, i);
      for (const part of longNameEntries(e.name, shortNameChecksum(short))) append(part);
      if ("folder" in e) {
        append(directoryEntry(short, ATTR_DIRECTORY, e.folder.cluster, 0, now));
        continue;
      }
      const { data, modified } = e.file;
      append(directoryEntry(short, ATTR_ARCHIVE, allocate(data.size), data.size, modified ?? now));
      contents.push(data, padding(data.size));
    }
    lists.push(list);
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
    mbr, reserved, ...Array.from({ length: FATS }, () => [fat, unusedFat]).flat(), ...lists, ...contents,
    ...(bytes === undefined ? [new Uint8Array(freeBytes)] : []),
  ]);
  const size = (PART_START + g.sectors) * SECTOR;
  const filled = (PART_START + g.dataStart) * SECTOR + g.clusters * clusterBytes - (bytes === undefined ? 0 : freeBytes);
  if (blob.size !== filled) throw new Error(`The stick image has ${blob.size} bytes instead of ${filled}`);
  return { blob, size, free: freeBytes, names };
}
