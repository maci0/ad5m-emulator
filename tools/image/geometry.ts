// Shared eMMC geometry, GPT, and U-Boot environment helpers for AD5M Pro.
//
// Sources, in ~/Projects/ad5m-decomp:
//   docs/board-notes/partition-map.md
//   tools/build/build-stock-reserved-gpt.py
//   tools/build/build-stock-disk-image.py
// SPDX-License-Identifier: GPL-2.0-or-later

import { crc32 } from 'node:zlib';

export const SECTOR_SIZE = 512;
export const RESERVED_SECTORS = 73728; // 36 MiB
export const RESERVED_SIZE = RESERVED_SECTORS * SECTOR_SIZE;

export const LBA_GPT_HEADER = 1;
export const LBA_GPT_ENTRIES = 2;
export const LBA_LOGICAL_OFFSET = 40960; // 20 MiB, Allwinner's copy of the table

export const DISK_LAST_LBA = 15269887;
export const DISK_TOTAL_SECTORS = DISK_LAST_LBA + 1;
export const DISK_TOTAL_SIZE = DISK_TOTAL_SECTORS * SECTOR_SIZE;

export const FIRST_USABLE_LBA = 73728;
export const LAST_USABLE_LBA = 15269854;
export const LBA_BACKUP_GPT_ENTRIES = LAST_USABLE_LBA + 1;
export const LBA_BACKUP_GPT_HEADER = DISK_LAST_LBA;
export const BACKUP_GPT_ENTRY_SECTORS = LBA_BACKUP_GPT_HEADER - LBA_BACKUP_GPT_ENTRIES;
export const BACKUP_GPT_SECTORS = DISK_TOTAL_SECTORS - LBA_BACKUP_GPT_ENTRIES;

const DISK_GUID = 'ab6f3888-569a-4926-9668-80941dcb40bc';
const BASIC_DATA_TYPE_GUID = 'ebd0a0a2-b9e5-4433-87c0-68b6b72699c7';
const PART_ATTR_SUNXI = 0x8000000000000000n;
const GPT_ENTRY_SIZE = 128;

export interface Partition { name: string; firstLba: number; /** Belongs to the partition. */ lastLba: number; guid: string }

const partition = (name: string, firstLba: number, lastLba: number, guid: string): Partition => ({ name, firstLba, lastLba, guid });

export const PARTITIONS = [
  partition('boot-resource', 73728, 142603, 'a0085546-4166-744a-a353-fca9272b8e45'),
  partition('env', 142604, 144651, 'a0085546-4166-744a-a353-fca9272b8e46'),
  partition('env-redund', 144652, 146699, 'a0085546-4166-744a-a353-fca9272b8e47'),
  partition('boot', 146700, 217099, 'a0085546-4166-744a-a353-fca9272b8e48'),
  partition('dsp0', 217100, 219147, 'a0085546-4166-744a-a353-fca9272b8e49'),
  partition('rootfs', 219148, 2840587, 'a0085546-4166-744a-a353-fca9272b8e4a'),
  partition('UDISK', 2840588, 15269854, 'a0085546-4166-744a-a353-fca9272b8e4b'),
] as const;

/** First byte and length of a partition. */
export function placeOf(name: string): { offset: number; size: number } {
  const p = PARTITIONS.find((q) => q.name === name);
  if (!p) throw new Error(`no partition ${name}`);
  return { offset: p.firstLba * SECTOR_SIZE, size: (p.lastLba - p.firstLba + 1) * SECTOR_SIZE };
}

// Fixed, so that two builds give the same bytes.
export const SOURCE_DATE_EPOCH = 1700000000;
export const ROOTFS_UUID = '5b5d4e2a-1111-4000-8000-000000000006';
export const ROOTFS_HASH_SEED = '5b5d4e2a-1111-4000-8000-000000000016';
export const UDISK_UUID = '5b5d4e2a-1111-4000-8000-000000000007';
export const UDISK_HASH_SEED = '5b5d4e2a-1111-4000-8000-000000000017';

/** 4 bytes of CRC-32, 1 byte flag, data. */
const ENV_REDUND_SLOT_SIZE = 128 * 1024;

/** SHA-256 of the official OTA packages of the Adventurer5MPro. */
export const KNOWN_OTA_SHA256: Readonly<Record<string, string>> = {
  '5.1.9': 'f024772c23032377bc961bc4e999544cb44a7a15c654b3af354b2deb7d00890a',
  '5.2.0': '9ed6db598580073613f80dad030114e0f69c3485138f09c9aa9bfb9caf880778',
};
export const DEFAULT_OTA_VERSION = '5.2.0';

export const DEFAULT_UBOOT_ENV: readonly string[] = [
  'baudrate=115200',
  'bootcmd=run boot_uImage',
  'bootdelay=0',
  'boot_uImage=fatload mmc 0:1 0x40008000 uImage; fatload mmc 0:1 0x44000000 sunxi.dtb; bootm 0x40008000 - 0x44000000',
  'console=ttyS3,115200',
  'init=/init',
  'mmc_root=/dev/mmcblk0p6',
  'loglevel=8',
  'setargs_mmc=setenv bootargs console=${console} root=${mmc_root} rootwait init=${init} loglevel=${loglevel} gpt=1',
];

/** A GUID as GPT stores it: the first three groups are little endian. */
function guidBytes(text: string): Buffer {
  const b = Buffer.from(text.replaceAll('-', ''), 'hex');
  b.subarray(0, 4).reverse();
  b.subarray(4, 6).reverse();
  b.subarray(6, 8).reverse();
  return b;
}

function protectiveMbr(): Buffer {
  const mbr = Buffer.alloc(SECTOR_SIZE);
  // Status, first CHS, type 0xEE, last CHS.
  mbr.set([0x00, 0x00, 0x02, 0x00, 0xee, 0xff, 0xff, 0xff], 0x1be);
  mbr.writeUInt32LE(1, 0x1c6);
  mbr.writeUInt32LE(0xffffffff, 0x1ca);
  mbr.set([0x55, 0xaa], 0x1fe);
  return mbr;
}

function gptEntries(): Buffer {
  const entries = Buffer.alloc(PARTITIONS.length * GPT_ENTRY_SIZE);
  PARTITIONS.forEach((p, i) => {
    const at = i * GPT_ENTRY_SIZE;
    guidBytes(BASIC_DATA_TYPE_GUID).copy(entries, at);
    guidBytes(p.guid).copy(entries, at + 16);
    entries.writeBigUInt64LE(BigInt(p.firstLba), at + 32);
    entries.writeBigUInt64LE(BigInt(p.lastLba), at + 40);
    entries.writeBigUInt64LE(PART_ATTR_SUNXI, at + 48);
    entries.write(p.name, at + 56, 'utf16le');
  });
  return entries;
}

function gptHeader(entries: Buffer, currentLba: number, backupLba: number, entriesLba: number): Buffer {
  const h = Buffer.alloc(SECTOR_SIZE);
  h.write('EFI PART', 0, 'latin1');
  h.writeUInt32LE(0x00010000, 8);
  h.writeUInt32LE(92, 12);
  h.writeUInt32LE(1, 20); // reserved1, as Allwinner's sunxi_gpt has it
  [currentLba, backupLba, FIRST_USABLE_LBA, LAST_USABLE_LBA].forEach((lba, i) => h.writeBigUInt64LE(BigInt(lba), 24 + 8 * i));
  guidBytes(DISK_GUID).copy(h, 56);
  h.writeBigUInt64LE(BigInt(entriesLba), 72);
  h.writeUInt32LE(PARTITIONS.length, 80);
  h.writeUInt32LE(GPT_ENTRY_SIZE, 84);
  h.writeUInt32LE(crc32(entries), 88);
  h.writeUInt32LE(crc32(h.subarray(0, 92)), 16);
  return h;
}

/** Protective MBR, primary GPT header and entries. */
export function buildPrimaryGpt(): Buffer {
  const entries = gptEntries();
  return Buffer.concat([protectiveMbr(), gptHeader(entries, LBA_GPT_HEADER, LBA_BACKUP_GPT_HEADER, LBA_GPT_ENTRIES), entries]);
}

/** The 33 sectors of the backup: 32 of entries, one header. */
export function buildBackupGpt(): Buffer {
  const entries = gptEntries();
  const block = Buffer.alloc(BACKUP_GPT_ENTRY_SECTORS * SECTOR_SIZE);
  entries.copy(block);
  return Buffer.concat([block, gptHeader(entries, LBA_BACKUP_GPT_HEADER, LBA_GPT_HEADER, LBA_BACKUP_GPT_ENTRIES)]);
}

/** One slot of a redundant U-Boot environment, padded with zeros to the partition. */
export function buildUbootEnv(entries: readonly string[] = DEFAULT_UBOOT_ENV, flag = 1, partSize = 1048576): Buffer {
  const body = Buffer.from(`${entries.join('\0')}\0\0`, 'latin1');
  const capacity = ENV_REDUND_SLOT_SIZE - 5;
  if (body.length > capacity) throw new Error(`U-Boot env (${body.length} B) exceeds slot capacity (${capacity} B)`);
  const out = Buffer.alloc(Math.max(partSize, ENV_REDUND_SLOT_SIZE));
  body.copy(out, 5);
  out.writeUInt32LE(crc32(out.subarray(5, ENV_REDUND_SLOT_SIZE)), 0);
  out[4] = flag;
  return out;
}
