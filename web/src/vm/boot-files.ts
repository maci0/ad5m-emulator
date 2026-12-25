// Takes out of an eMMC image what the machine needs beside its disk: the
// firmware of the two controller boards from the root file system, and for a
// direct kernel boot the kernel, device tree and boot logo from the FAT
// partition that U-Boot reads (tools/image/geometry.ts, boot_uImage). Tells
// whether the image has a boot0 to start from. Reads only.
// SPDX-License-Identifier: GPL-2.0-or-later

import { crc32, MAX_DISK } from '../disk/local-image';
import type { DiskRead } from './disk-ring';

export interface BootFiles {
  kernel: Uint8Array;
  dtb: Uint8Array;
  logo: Uint8Array | null;
  /** Null if the image has no firmware package for the controller boards. */
  controllers: { mainboard: Uint8Array; eboard: Uint8Array } | null;
  /** Version of an installed Forge-X. */
  forgeX: string | null;
  /** Version of the official software that is installed. An update from a stick changes it. */
  software: string | null;
  /** The stock software has run on this disk: it makes its Klipper configuration, which Forge-X needs, at its first start. */
  startedOnce: boolean;
  /** The boot ROM finds a boot0: the printer starts from there. Else only its kernel can be started. */
  boot0: boolean;
}

const SECTOR = 512;
/** Larger than any file wanted here; bounds what a damaged image can ask for. */
const MAX_FILE = 64 << 20;
const CONTROL = 'opt/PROGRAM/control';
const SOFTWARE = 'opt/PROGRAM/software';

const viewOf = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);

function join(parts: readonly Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    const n = Math.min(p.length, size - at);
    out.set(p.subarray(0, n), at);
    at += n;
  }
  return out;
}

/**
 * For addresses that the image names itself. One outside of the emulated card is damage: the readers of a disk answer it
 * with an error of their own or with no bytes. After the end of the image there are zeros, as for the guest.
 */
const within = (read: DiskRead, partition: string): DiskRead => async (offset, length) => {
  if (offset + length > MAX_DISK) throw new Error(`Damaged address in the ${partition} partition`);
  const data = await read(offset, length);
  return data.length === length ? data : join([data], length);
};

function checkSize(size: number): void {
  if (size > MAX_FILE) throw new Error('A boot file in the image has an impossible size');
}

/**
 * U-Boot refuses a kernel whose checksums are wrong (include/image.h, struct image_header). QEMU starts anything, and
 * the page would wait for it for ever.
 */
function checkKernel(file: Uint8Array): void {
  const v = viewOf(file);
  const head = file.slice(0, 64);
  head.fill(0, 4, 8);
  if (file.length < 64 || v.getUint32(0) !== 0x27051956 || crc32(head) !== v.getUint32(4)
    || crc32(file.subarray(64, 64 + v.getUint32(12))) !== v.getUint32(24)) {
    throw new Error('The kernel in the boot partition is damaged');
  }
}

/** Devicetree Specification 0.4, 5.2. */
function checkDeviceTree(file: Uint8Array): void {
  const v = viewOf(file);
  if (file.length < 40 || v.getUint32(0) !== 0xd00dfeed || v.getUint32(4) > file.length) throw new Error('The device tree in the boot partition is damaged');
}

/** Byte offsets of the GPT partitions by name. */
async function partitions(read: DiskRead): Promise<Map<string, number>> {
  const v = viewOf(await read(2 * SECTOR, 32 * SECTOR));
  const found = new Map<string, number>();
  for (let at = 0; at < v.byteLength; at += 128) {
    const start = Number(v.getBigUint64(at + 32, true)) * SECTOR;
    let name = '';
    for (let i = 0; i < 36; i++) {
      const c = v.getUint16(at + 56 + 2 * i, true);
      if (c === 0) break;
      name += String.fromCharCode(c);
    }
    if (start > 0) found.set(name, start);
  }
  return found;
}

/** Files of a FAT16 or FAT32 root directory, by upper-case 8.3 name. */
export async function openFat(disk: DiskRead, base: number): Promise<(name: string) => Promise<Uint8Array | null>> {
  const read = within(disk, 'boot');
  const b = viewOf(await read(base, SECTOR));
  const sector = b.getUint16(11, true);
  const cluster = b.getUint8(13) * sector;
  const reserved = b.getUint16(14, true) * sector;
  const rootEntries = b.getUint16(17, true);
  const fat32 = b.getUint16(22, true) === 0;
  const fatSize = (fat32 ? b.getUint32(36, true) : b.getUint16(22, true)) * sector;
  if (b.getUint16(510, true) !== 0xaa55 || sector < SECTOR || cluster === 0 || fatSize === 0 || fatSize > MAX_FILE) {
    throw new Error('The boot partition holds no FAT file system');
  }
  const rootAt = reserved + b.getUint8(16) * fatSize;
  const dataAt = rootAt + Math.ceil((rootEntries * 32) / sector) * sector;
  const sectors = b.getUint16(19, true) || b.getUint32(32, true);
  if (!fat32 && (sectors * sector - dataAt) / cluster < 4085) throw new Error('FAT12 is not supported');
  const fat = viewOf(await read(base + reserved, fatSize));

  const chain = async (first: number, size: number): Promise<Uint8Array> => {
    const parts: Uint8Array[] = [];
    let left = size;
    for (let c = first; left > 0;) {
      // One read per run of consecutive clusters.
      const start = c;
      let count = 0;
      do {
        if (c < 2 || (c + 1) * (fat32 ? 4 : 2) > fat.byteLength) throw new Error('Damaged FAT chain in the boot partition');
        count++;
        c = fat32 ? fat.getUint32(c * 4, true) & 0xfffffff : fat.getUint16(c * 2, true);
      } while (c === start + count && count * cluster < left);
      const n = Math.min(left, count * cluster);
      parts.push(await read(base + dataAt + (start - 2) * cluster, n));
      left -= n;
      if (c >= (fat32 ? 0xffffff8 : 0xfff8)) break;
    }
    return join(parts, size - left);
  };

  const root = fat32
    ? await chain(b.getUint32(44, true), cluster)
    : await read(base + rootAt, rootEntries * 32);
  const d = viewOf(root);
  return async (name) => {
    const [stem = '', ext = ''] = name.split('.');
    const wanted = stem.padEnd(8) + ext.padEnd(3);
    for (let at = 0; at + 32 <= root.length && root[at] !== 0; at += 32) {
      const attributes = d.getUint8(at + 11);
      if (attributes & 0x18 || String.fromCharCode(...root.subarray(at, at + 11)) !== wanted) continue;
      const size = d.getUint32(at + 28, true);
      checkSize(size);
      const data = await chain(d.getUint16(at + 20, true) * 65536 * Number(fat32) + d.getUint16(at + 26, true), size);
      if (data.length !== size) throw new Error(`${name} in the boot partition is incomplete`);
      return data;
    }
    return null;
  };
}

interface Inode { directory: boolean; size: number; extents: Uint8Array }

/**
 * Files and directories of an ext4 file system with extents. The journal is
 * not replayed; the firmware is only written by updates.
 */
export class Ext4 {
  private constructor(
    private readonly read: DiskRead, private readonly base: number,
    private readonly block: number, private readonly perGroup: number,
    private readonly inodeSize: number, private readonly descSize: number,
    private readonly inodes: number,
  ) {}

  static async open(disk: DiskRead, base: number): Promise<Ext4> {
    const read = within(disk, 'root');
    const s = viewOf(await read(base + 1024, 1024));
    // 64 KiB is the largest block of ext4. A shift by more can also give 0 or less.
    const shift = s.getUint32(24, true);
    const block = 1024 << shift;
    const wide = (s.getUint32(96, true) & 0x80) !== 0;
    const inodeSize = s.getUint16(88, true);
    const perGroup = s.getUint32(40, true);
    const descSize = wide ? s.getUint16(254, true) : 32;
    if (s.getUint16(56, true) !== 0xef53 || shift > 6 || inodeSize < 128 || perGroup === 0 || descSize < 32) {
      throw new Error('The root partition holds no ext4 file system');
    }
    return new Ext4(read, base, block, perGroup, inodeSize, descSize, s.getUint32(0, true));
  }

  private async inode(n: number): Promise<Inode> {
    if (n < 1 || n > this.inodes) throw new Error('Damaged directory in the root partition');
    const group = Math.floor((n - 1) / this.perGroup);
    // The descriptors follow the block of the superblock.
    const table = (this.block === 1024 ? 2 : 1) * this.block;
    const g = viewOf(await this.read(this.base + table + group * this.descSize, this.descSize));
    const at = (g.getUint32(8, true) + (this.descSize >= 64 ? g.getUint32(40, true) * 2 ** 32 : 0)) * this.block;
    const raw = await this.read(this.base + at + ((n - 1) % this.perGroup) * this.inodeSize, 128);
    const v = viewOf(raw);
    if (!(v.getUint32(32, true) & 0x80000)) throw new Error('A file in the root partition has no extents');
    return {
      directory: v.getUint16(0, true) >> 12 === 4,
      size: v.getUint32(4, true) + v.getUint32(108, true) * 2 ** 32,
      extents: raw.subarray(40, 100),
    };
  }

  private async content({ size, extents }: Inode): Promise<Uint8Array> {
    checkSize(size);
    const out = new Uint8Array(size);
    // Every node leads to a block of the file, so a damaged tree that repeats itself has more of them.
    let left = Math.ceil(size / this.block) + 6;
    // Extents do not overlap, so together they are no larger than the file.
    let bytes = size;
    const walk = async (node: Uint8Array, depth: number): Promise<void> => {
      const v = viewOf(node);
      if (v.getUint16(0, true) !== 0xf30a || v.getUint16(6, true) !== depth || left-- <= 0) throw new Error('Damaged extent in the root partition');
      const count = v.getUint16(2, true);
      if (12 + count * 12 > node.length) throw new Error('Damaged extent in the root partition');
      for (let at = 12; at < 12 + count * 12; at += 12) {
        if (depth > 0) {
          const child = v.getUint32(at + 4, true) + v.getUint16(at + 8, true) * 2 ** 32;
          await walk(await this.read(this.base + child * this.block, this.block), depth - 1);
          continue;
        }
        const len = v.getUint16(at + 4, true);
        const to = v.getUint32(at, true) * this.block;
        // Over 32768: allocated but never written, reads as zeros.
        if (len > 32768 || to >= size) continue;
        const from = v.getUint32(at + 8, true) + v.getUint16(at + 6, true) * 2 ** 32;
        const length = Math.min(len * this.block, size - to);
        bytes -= length;
        if (bytes < 0) throw new Error('Damaged extent in the root partition');
        out.set(await this.read(this.base + from * this.block, length), to);
      }
    };
    const depth = viewOf(extents).getUint16(6, true);
    if (depth > 5) throw new Error('Damaged extent in the root partition');
    await walk(extents, depth);
    return out;
  }

  /** Name to inode. Hashed directories keep this linear layout. */
  private async entries(dir: Inode): Promise<Map<string, number>> {
    const found = new Map<string, number>();
    if (!dir.directory) return found;
    const data = await this.content(dir);
    const v = viewOf(data);
    for (let at = 0; at + 8 <= data.length;) {
      const inode = v.getUint32(at, true);
      const len = v.getUint16(at + 4, true);
      if (len < 8 || at + len > data.length) throw new Error('Damaged directory in the root partition');
      const name = new TextDecoder().decode(data.subarray(at + 8, at + 8 + v.getUint8(at + 6)));
      if (inode !== 0 && name !== '') found.set(name, inode);
      at += len;
    }
    return found;
  }

  private async find(path: string): Promise<Inode | null> {
    let node = await this.inode(2);
    for (const name of path.split('/').filter(Boolean)) {
      const n = (await this.entries(node)).get(name);
      if (n === undefined) return null;
      node = await this.inode(n);
    }
    return node;
  }

  /** Names in a directory, empty if it does not exist. */
  async list(path: string): Promise<string[]> {
    const node = await this.find(path);
    return node ? [...(await this.entries(node)).keys()].filter((n) => n !== '.' && n !== '..') : [];
  }

  async file(path: string): Promise<Uint8Array | null> {
    const node = await this.find(path);
    return node && !node.directory ? this.content(node) : null;
  }
}

const newestFirst = (names: readonly string[]) =>
  [...names].sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));

/** The newest unpacked control package that has both images. */
async function controllers(fs: Ext4): Promise<BootFiles['controllers']> {
  for (const version of newestFirst(await fs.list(CONTROL))) {
    const dir = `${CONTROL}/${version}`;
    const names = newestFirst(await fs.list(dir));
    const main = names.find((n) => /^Mainboard-.*\.bin$/.test(n));
    const end = names.find((n) => /^Eboard-.*\.hex$/.test(n));
    if (!main || !end) continue;
    const [mainboard, eboard] = [await fs.file(`${dir}/${main}`), await fs.file(`${dir}/${end}`)];
    if (mainboard && eboard) return { mainboard, eboard };
  }
  return null;
}

/** Its installer writes the version there (seen with 1.4.2). Anything else in that file is no name to show. */
async function forgeX(fs: Ext4): Promise<string | null> {
  const text = new TextDecoder().decode(await fs.file('/opt/config/mod/version.txt') ?? new Uint8Array()).trim();
  return VERSION.test(text) ? text : null;
}

/** Its start scripts take the only folder there, and an update deletes the others (update_software() in flashforge_init.sh). */
async function software(fs: Ext4): Promise<string | null> {
  const found = (await fs.list(SOFTWARE)).filter((n) => VERSION.test(n));
  return found.length === 1 ? found[0]! : null;
}

/** Both places in the user area where the ROM looks, and what it checks (qemu/overlay/hw/arm/ad5m/t113-brom.c). */
const BOOT0_AT = [16 * SECTOR, 256 * SECTOR];
const SRAM_BYTES = 192 << 10;
const EGON_STAMP = 0x5f0a6c39;

async function hasBoot0(read: DiskRead): Promise<boolean> {
  for (const at of BOOT0_AT) {
    const head = await read(at, SECTOR);
    const length = viewOf(head).getUint32(16, true);
    if (new TextDecoder().decode(head.subarray(4, 12)) !== 'eGON.BT0' || length < SECTOR || length > SRAM_BYTES || length % SECTOR !== 0) continue;
    const v = viewOf(await read(at, length));
    let sum = 0;
    for (let i = 0; i < length; i += 4) sum = (sum + (i === 12 ? EGON_STAMP : v.getUint32(i, true))) >>> 0;
    if (sum === v.getUint32(12, true)) return true;
  }
  return false;
}

export const VERSION = /^\d{1,3}(\.\d{1,3}){1,3}$/;

export async function readBootFiles(disk: { read: DiskRead }): Promise<BootFiles> {
  const table = await partitions(disk.read);
  const boot = table.get('boot-resource');
  const rootfs = table.get('rootfs');
  if (boot === undefined || rootfs === undefined) throw new Error('The image has not the partitions of the printer');
  const fat = await openFat(disk.read, boot);
  const [kernel, dtb, logo] = [await fat('UIMAGE'), await fat('SUNXI.DTB'), await fat('BOOTLOGO.BMP')];
  if (!kernel || !dtb) throw new Error('The image has no kernel or device tree in its boot partition');
  checkKernel(kernel);
  checkDeviceTree(dtb);
  const fs = await Ext4.open(disk.read, rootfs);
  return { kernel, dtb, logo, controllers: await controllers(fs), forgeX: await forgeX(fs), software: await software(fs), startedOnce: await fs.file('opt/config/printer.cfg') !== null, boot0: await hasBoot0(disk.read) };
}
