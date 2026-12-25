// Generated eMMC images for the unit and browser tests. Not part of the site.
// SPDX-License-Identifier: GPL-2.0-or-later

import { crc32 } from "node:zlib";
import { PARTITION_NAMES } from "./local-image";

export const SECTOR = 512;
/** tools/image/geometry.ts: the first LBA of each partition, then the end. */
export const REAL = [73728, 142604, 144652, 146700, 217100, 219148, 2840588, 15269855];
export const REAL_DISK = 15269888;
export const SMALL = [2048, 2064, 2080, 2096, 2112, 2128, 4096, 20480];
export const SMALL_DISK = 20513;

export function table(starts: number[], diskSectors: number, names: readonly string[] = PARTITION_NAMES): Buffer {
  const entries = Buffer.alloc(names.length * 128);
  names.forEach((name, i) => {
    entries.fill(0x11, i * 128, i * 128 + 32);
    entries.writeBigUInt64LE(BigInt(starts[i]!), i * 128 + 32);
    entries.writeBigUInt64LE(BigInt(starts[i + 1]! - 1), i * 128 + 40);
    entries.write(name, i * 128 + 56, "utf16le");
  });
  const header = Buffer.alloc(92);
  header.write("EFI PART", "latin1");
  header.writeUInt32LE(0x10000, 8);
  header.writeUInt32LE(92, 12);
  header.writeUInt32LE(1, 20); // as sunxi_gpt writes it
  header.writeBigUInt64LE(1n, 24);
  header.writeBigUInt64LE(BigInt(diskSectors - 1), 32);
  header.writeBigUInt64LE(2n, 72);
  header.writeUInt32LE(names.length, 80);
  header.writeUInt32LE(128, 84);
  header.writeUInt32LE(crc32(entries), 88);
  header.writeUInt32LE(crc32(header), 16);
  return Buffer.concat([Buffer.alloc(SECTOR), header, Buffer.alloc(SECTOR - 92), entries]);
}

/** A 10 MiB disk with the same partitions, a marker in rootfs and one at the end of UDISK. */
export function small(sectors = SMALL_DISK, names?: readonly string[]): Buffer {
  const disk = Buffer.alloc(SMALL_DISK * SECTOR);
  table(SMALL, SMALL_DISK, names).copy(disk);
  disk.write("rootfs-marker", 2128 * SECTOR + 3);
  disk.write("end", SMALL[7]! * SECTOR - 3);
  return disk.subarray(0, sectors * SECTOR);
}
