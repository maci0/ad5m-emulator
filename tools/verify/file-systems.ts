// What ext4 has noted about itself on a disk image, for trials on systems that
// have no e2fsck. Offsets of the superblock: fs/ext4/ext4.h of Linux.
// SPDX-License-Identifier: GPL-2.0-or-later

import { closeSync, openSync, readSync } from 'node:fs';

const SECTOR = 512;
const MAGIC = 0xef53;
const ERROR_FS = 2;

export interface FileSystem {
  /** Number of the partition, from 1. */
  partition: number;
  /** Errors that Linux met and noted, and its mark that a check is needed. */
  errors: number;
  marked: boolean;
  /** Time of the last whole check, s. e2fsck writes it. */
  checked: number;
}

/** The ext4 file systems in the partitions of the GPT of `path`. */
export function fileSystems(path: string): FileSystem[] {
  const fd = openSync(path, 'r');
  const read = (at: number, length: number): DataView => {
    const data = new Uint8Array(length);
    if (readSync(fd, data, 0, length, at) !== length) throw new Error(`${path} is cut off`);
    return new DataView(data.buffer);
  };
  try {
    const head = read(SECTOR, SECTOR);
    if (head.getUint32(0) !== 0x45464920 || head.getUint32(4) !== 0x50415254) throw new Error(`${path} has no GPT`);
    const [at, count, size] = [Number(head.getBigUint64(72, true)) * SECTOR, head.getUint32(80, true), head.getUint32(84, true)];
    if (count > 256 || size < 128 || size > 4096) throw new Error(`${path} has a damaged GPT`);
    const table = read(at, count * size);
    const found: FileSystem[] = [];
    for (let i = 0; i < count; i++) {
      const first = Number(table.getBigUint64(i * size + 32, true));
      if (first === 0) continue;
      const s = read(first * SECTOR + 1024, 1024);
      if (s.getUint16(0x38, true) !== MAGIC) continue;
      found.push({ partition: i + 1, errors: s.getUint32(0x194, true), marked: (s.getUint16(0x3a, true) & ERROR_FS) !== 0, checked: s.getUint32(0x40, true) });
    }
    return found;
  } finally {
    closeSync(fd);
  }
}
