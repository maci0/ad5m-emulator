// Read-only maps from disk bytes to files, for the images build-disk makes.
//
// Everything is parsed from the image itself: the GPT, FAT32 and ext4. Layouts
// follow the UEFI specification, the Microsoft FAT specification and
// Documentation/filesystems/ext4 in the kernel tree. Unsupported features throw.
// web/src/disk/fat32.ts reads FAT32 too, but does not say where a file lies.
// SPDX-License-Identifier: GPL-2.0-or-later

import { dlopen, FFIType } from 'bun:ffi';
import { readSync } from 'node:fs';

const SECTOR = 512;

// ext4 incompat features that change the layout this parser relies on:
// compression, meta_bg, inline_data, encrypt.
const EXT4_UNSUPPORTED = 0x1 | 0x10 | 0x8000 | 0x10000;

/** In bytes. */
export interface Run { fileOff: number; diskOff: number; length: number }
/** A regular file, with every name it has. */
export interface FileMap { paths: string[]; size: number; runs: Run[] }
export interface Range { off: number; length: number }
export interface FsMap {
  files: FileMap[];
  metadata: Range[];
  /** ext4 links that are stored in their inode: path to target. */
  links: Map<string, string>;
}

/** Order of code points, which is the order of the UTF-8 bytes. */
export const byText = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function pread(fd: number, off: number, length: number): Buffer {
  const data = Buffer.allocUnsafe(length);
  let have = 0;
  while (have < length) {
    const n = readSync(fd, data, have, length - have, off + have);
    if (n === 0) throw new Error(`Short read at ${off}: ${have} of ${length} bytes`);
    have += n;
  }
  return data;
}

const SEEK_DATA = 3;
const SEEK_HOLE = 4;
const { symbols: libc } = dlopen('libc.so.6', { lseek: { args: [FFIType.i32, FFIType.i64, FFIType.i32], returns: FFIType.i64 } });

/** The [start, end) parts of a range that are not sparse holes. */
export function* dataRanges(fd: number, start: number, end: number): Generator<[start: number, end: number]> {
  let pos = start;
  while (pos < end) {
    pos = Number(libc.lseek(fd, pos, SEEK_DATA));
    // Below 0 (ENXIO): only a hole remains.
    if (pos < 0 || pos >= end) return;
    const stop = Math.min(end, Number(libc.lseek(fd, pos, SEEK_HOLE)));
    yield [pos, stop];
    pos = stop;
  }
}

/** The content of a file as the image stores it. */
export function readFile(fd: number, item: FileMap): Buffer {
  const out = Buffer.alloc(item.size);
  for (const { fileOff, diskOff, length } of item.runs) {
    const take = Math.min(length, item.size - fileOff);
    if (take > 0) pread(fd, diskOff, take).copy(out, fileOff);
  }
  return out;
}

export interface GptPart { name: string; start: number; end: number }

/** The partitions by their place, in bytes; none without a GPT. */
export function readGpt(fd: number, diskSize: number): GptPart[] {
  if (diskSize < 34 * SECTOR) return [];
  const header = pread(fd, SECTOR, 92);
  if (header.toString('latin1', 0, 8) !== 'EFI PART') return [];
  const entries = Number(header.readBigUInt64LE(72)) * SECTOR;
  const [count, size] = [header.readUInt32LE(80), header.readUInt32LE(84)];
  const parts: GptPart[] = [];
  for (let i = 0; i < count; i++) {
    const entry = pread(fd, entries + i * size, 128);
    if (!entry.subarray(0, 16).some(Boolean)) continue;
    parts.push({
      name: entry.toString('utf16le', 56, 128).replace(/\0+$/, ''),
      start: Number(entry.readBigUInt64LE(32)) * SECTOR,
      end: (Number(entry.readBigUInt64LE(40)) + 1) * SECTOR,
    });
  }
  return parts.sort((a, b) => a.start - b.start);
}

function mapFat32(fd: number, base: number): FsMap {
  const boot = pread(fd, base, SECTOR);
  const [bps, spc, reserved, nfats] = [boot.readUInt16LE(11), boot[13]!, boot.readUInt16LE(14), boot[16]!];
  const fatSectors = boot.readUInt32LE(36);
  if (bps !== SECTOR || boot.readUInt16LE(22) !== 0) throw new Error('Not a FAT32 filesystem with 512-byte sectors');
  const fat = pread(fd, base + reserved * bps, fatSectors * bps);
  const dataOff = base + (reserved + nfats * fatSectors) * bps;
  const clusterSize = spc * bps;
  const out: FsMap = { files: [], metadata: [{ off: base, length: dataOff - base }], links: new Map() };

  const chain = (first: number, size: number): Run[] => {
    const runs: Run[] = [];
    let pos = 0;
    for (let cluster = first; cluster >= 2 && cluster < 0x0ffffff8 && pos < size; cluster = fat.readUInt32LE(cluster * 4) & 0x0fffffff) {
      const diskOff = dataOff + (cluster - 2) * clusterSize;
      const last = runs.at(-1);
      if (last && last.diskOff + last.length === diskOff) last.length += clusterSize;
      else runs.push({ fileOff: pos, diskOff, length: clusterSize });
      pos += clusterSize;
      if (pos > Math.floor(fat.length / 4) * clusterSize) throw new Error('FAT chain loops');
    }
    return runs;
  };

  const walk = (cluster: number, prefix: string): void => {
    const runs = chain(cluster, Infinity);
    out.metadata.push(...runs.map(({ diskOff, length }) => ({ off: diskOff, length })));
    const data = Buffer.concat(runs.map((r) => pread(fd, r.diskOff, r.length)));
    let longName = '';
    for (let pos = 0; pos < data.length; pos += 32) {
      const entry = data.subarray(pos, pos + 32);
      const attributes = entry[11]!;
      if (entry[0] === 0) break;
      if (entry[0] === 0xe5) {
        longName = '';
        continue;
      }
      if (attributes === 0x0f) {
        const part = Buffer.concat([entry.subarray(1, 11), entry.subarray(14, 26), entry.subarray(28, 32)]).toString('utf16le');
        longName = part.split('\0')[0]! + longName;
        continue;
      }
      const [stem, ext] = [entry.toString('latin1', 0, 8).trimEnd(), entry.toString('latin1', 8, 11).trimEnd()];
      const name = longName || (ext ? `${stem}.${ext}` : stem);
      longName = '';
      // 0x08: volume label.
      if (attributes & 0x08 || name === '.' || name === '..') continue;
      const first = entry.readUInt16LE(20) * 65536 + entry.readUInt16LE(26);
      const size = entry.readUInt32LE(28);
      if (attributes & 0x10) walk(first, `${prefix}${name}/`);
      else out.files.push({ paths: [prefix + name], size, runs: chain(first, size) });
    }
  };

  walk(boot.readUInt32LE(44), '');
  return out;
}

/** A name as text. Bytes that are not UTF-8 become U+DC80 to U+DCFF, so that two names never look the same. */
function nameOf(raw: Buffer): string {
  const text = raw.toString('utf8');
  if (!text.includes('\ufffd') || Buffer.from(text).equals(raw)) return text;
  return Array.from(raw, (c) => String.fromCharCode(c < 0x80 ? c : 0xdc00 + c)).join('');
}

function mapExt4(fd: number, base: number): FsMap {
  const sb = pread(fd, base + 1024, 1024);
  if (sb.readUInt16LE(0x38) !== 0xef53) throw new Error('Not an ext4 filesystem');
  const incompat = sb.readUInt32LE(0x60);
  if (incompat & EXT4_UNSUPPORTED) throw new Error(`Unsupported ext4 features 0x${incompat.toString(16)}`);
  if (!(sb.readUInt32LE(0x64) & 0x1)) throw new Error('ext4 without sparse_super is not supported');
  const bs = 1024 * 2 ** sb.readUInt32LE(0x18);
  if (bs !== 4096) throw new Error(`Unsupported ext4 block size ${bs}`);
  const wide = (incompat & 0x80) !== 0;
  const descSize = wide ? sb.readUInt16LE(0xfe) : 32;
  const [inodes, perGroup, inodeSize] = [sb.readUInt32LE(0), sb.readUInt32LE(0x28), sb.readUInt16LE(0x58)];
  const blocks = sb.readUInt32LE(4) + (wide ? sb.readUInt32LE(0x150) * 2 ** 32 : 0);
  const blocksPerGroup = sb.readUInt32LE(0x20);
  const reservedGdt = sb.readUInt16LE(0xce);
  const groups = Math.ceil(blocks / blocksPerGroup);
  const gdtBlocks = Math.ceil((groups * descSize) / bs);
  const gdt = pread(fd, base + bs, gdtBlocks * bs);
  const tableBlocks = Math.floor((perGroup * inodeSize) / bs);
  const meta = new Set<number>();
  const addMeta = (first: number, count: number): void => {
    for (let b = first; b < first + count; b++) meta.add(b);
  };

  // sparse_super: groups 0, 1 and the powers of 3, 5 and 7.
  const hasBackup = (group: number): boolean =>
    group <= 1 || [3, 5, 7].some((prime) => {
      let power = prime;
      while (power < group) power *= prime;
      return power === group;
    });

  const tables: number[] = [];
  for (let g = 0; g < groups; g++) {
    const at = g * descSize;
    const place = (o: number): number => gdt.readUInt32LE(at + o) + (wide ? gdt.readUInt32LE(at + o + 0x20) * 2 ** 32 : 0);
    const table = place(8);
    tables.push(table);
    meta.add(place(0));
    meta.add(place(4));
    addMeta(table, tableBlocks);
    if (hasBackup(g)) addMeta(g * blocksPerGroup, 1 + gdtBlocks + reservedGdt);
  }

  interface Extent { logical: number; physical: number; count: number }
  const extents = (node: Buffer): Extent[] => {
    if (node.readUInt16LE(0) !== 0xf30a) throw new Error('Bad ext4 extent node');
    const [count, depth] = [node.readUInt16LE(2), node.readUInt16LE(6)];
    const found: Extent[] = [];
    for (let i = 0; i < count; i++) {
      const at = 12 + i * 12;
      if (depth === 0) {
        const length = node.readUInt16LE(at + 4);
        // Longer means allocated but unwritten: reads as zero.
        if (length <= 32768) found.push({ logical: node.readUInt32LE(at), physical: node.readUInt16LE(at + 6) * 2 ** 32 + node.readUInt32LE(at + 8), count: length });
      } else {
        const child = node.readUInt16LE(at + 8) * 2 ** 32 + node.readUInt32LE(at + 4);
        meta.add(child);
        found.push(...extents(pread(fd, base + child * bs, bs)));
      }
    }
    return found;
  };

  const names = new Map<number, string[]>();
  const files = new Map<number, FileMap>();
  const dirs = new Map<number, Extent[]>();
  const targets = new Map<number, string>();
  tables.forEach((table, g) => {
    const raw = pread(fd, base + table * bs, tableBlocks * bs);
    for (let i = 0; i < perGroup; i++) {
      const number = g * perGroup + i + 1;
      const inode = raw.subarray(i * inodeSize, (i + 1) * inodeSize);
      const mode = inode.readUInt16LE(0);
      if (number > inodes || (mode === 0 && number !== 7)) continue;
      const acl = inode.readUInt32LE(0x68) + inode.readUInt16LE(0x76) * 2 ** 32;
      if (acl) meta.add(acl);
      if (number === 7) {
        // The resize inode maps the reserved GDT blocks, counted above,
        // through one double-indirect block.
        const indirect = inode.readUInt32LE(0x28 + 13 * 4);
        if (indirect) meta.add(indirect);
        continue;
      }
      const size = inode.readUInt32LE(4) + inode.readUInt32LE(0x6c) * 2 ** 32;
      const kind = mode & 0xf000;
      if (kind === 0xa000 && size < 60) {
        targets.set(number, nameOf(inode.subarray(0x28, 0x28 + size)));
        continue;
      }
      // Device nodes and FIFOs have no blocks.
      if (kind !== 0x8000 && kind !== 0x4000 && kind !== 0xa000) continue;
      if (!(inode.readUInt32LE(0x20) & 0x80000)) throw new Error(`Inode ${number} has no extents`);
      const runs = extents(inode.subarray(0x28, 0x64));
      if (kind === 0x8000 && number >= 11) {
        files.set(number, { paths: [], size, runs: runs.map((r) => ({ fileOff: r.logical * bs, diskOff: base + r.physical * bs, length: r.count * bs })) });
        continue;
      }
      for (const r of runs) addMeta(r.physical, r.count);
      if (kind === 0x4000) dirs.set(number, runs);
    }
  });

  const walk = (number: number, prefix: string): void => {
    const runs = dirs.get(number);
    if (!runs) throw new Error(`Inode ${number} is not a directory`);
    for (const { physical, count } of runs) {
      const data = pread(fd, base + physical * bs, count * bs);
      for (let pos = 0; pos < data.length; ) {
        const [child, length, nameLength, kind] = [data.readUInt32LE(pos), data.readUInt16LE(pos + 4), data[pos + 6]!, data[pos + 7]!];
        if (length < 8) throw new Error(`Bad directory entry in inode ${number}`);
        const name = nameOf(data.subarray(pos + 8, pos + 8 + nameLength));
        pos += length;
        // 0xDE: the checksum at the end of a block.
        if (child === 0 || name === '.' || name === '..' || kind === 0xde) continue;
        const known = names.get(child);
        if (known) known.push(prefix + name);
        else names.set(child, [prefix + name]);
        if (kind === 2) walk(child, `${prefix}${name}/`);
      }
    }
  };
  walk(2, '');

  const metadata: Range[] = [];
  for (const b of [...meta].sort((a, c) => a - c)) {
    const off = base + b * bs;
    const last = metadata.at(-1);
    if (last && last.off + last.length === off) last.length += bs;
    else metadata.push({ off, length: bs });
  }
  return {
    // By number: inode tables are read in that order.
    files: [...files].map(([number, item]) => ({ ...item, paths: (names.get(number) ?? []).sort(byText) })),
    metadata,
    links: new Map([...targets].flatMap(([number, target]) => (names.get(number) ?? []).map((path) => [path, target] as const))),
  };
}

/** Maps a FAT32 or ext4 partition; null for anything else. */
export function mapPartition(fd: number, start: number, end: number): FsMap | null {
  if (end - start < 4096) return null;
  const head = pread(fd, start, 2048);
  if (head.toString('latin1', 82, 90) === 'FAT32   ') return mapFat32(fd, start);
  if (head.readUInt16LE(1024 + 0x38) === 0xef53) return mapExt4(fd, start);
  return null;
}
