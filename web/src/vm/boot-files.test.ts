// SPDX-License-Identifier: GPL-2.0-or-later
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { table } from '../disk/test-image';
import { Ext4, openFat, readBootFiles } from './boot-files';

const tools = ['mke2fs', 'mformat', 'mcopy'];
const missing = tools.filter((t) => !Bun.which(t));
const dir = mkdtempSync(join(tmpdir(), 'boot-files-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(...cmd: string[]): void {
  const r = Bun.spawnSync(cmd, { timeout: 120_000 });
  if (!r.success) throw new Error(`${cmd[0]}: ${r.stderr.toString()}`);
}

/** Every 32-bit word differs, so a misplaced block shows. */
function pattern(length: number, seed: number): Uint8Array {
  const words = new Uint32Array(Math.ceil(length / 4)).map((_, i) => Math.imul(i + seed, 2654435761));
  return new Uint8Array(words.buffer, 0, length);
}

const MIB = 2 ** 20;
const START = { boot: 1 * MIB, root: 40 * MIB };
/** With the header that mkimage writes. */
function uImage(data: Uint8Array): Uint8Array {
  const file = Buffer.alloc(64 + data.length);
  file.writeUInt32BE(0x27051956, 0);
  file.writeUInt32BE(data.length, 12);
  file.writeUInt32BE(crc32(data), 24);
  file.writeUInt32BE(crc32(file.subarray(0, 64)), 4);
  file.set(data, 64);
  return file;
}
const kernel = uImage(pattern(3_000_001, 1));
const dtb = pattern(5000, 2);
new DataView(dtb.buffer).setUint32(0, 0xd00dfeed);
new DataView(dtb.buffer).setUint32(4, dtb.length);
const logo = pattern(100_000, 3);
/** As the boot ROM wants it. */
function boot0(length = 32 * 512, stamp = 0x5f0a6c39): Uint8Array {
  const file = Buffer.from(pattern(length, 6));
  file.write('eGON.BT0', 4, 'latin1');
  file.writeUInt32LE(stamp, 12);
  file.writeUInt32LE(length, 16);
  let sum = 0;
  for (let i = 0; i < length; i += 4) sum = (sum + file.readUInt32LE(i)) >>> 0;
  file.writeUInt32LE(sum, 12);
  return file;
}
const main = pattern(38_812, 4);
const eboard = pattern(94_590, 5);

/** `block` sets the ext4 block size; `control` the package directories; `software` those of the official software. */
async function image(name: string, block: number, control: Record<string, Record<string, Uint8Array>>, forgeX?: string, software: readonly string[] = []) {
  const at = (n: string) => join(dir, `${name}-${n}`);
  writeFileSync(at('fat'), '');
  truncateSync(at('fat'), 36 * MIB);
  run('mformat', '-i', at('fat'), '-c', '4', '::');
  const put = (file: string, data: Uint8Array) => {
    writeFileSync(at('tmp'), data);
    run('mcopy', '-o', '-i', at('fat'), at('tmp'), `::${file}`);
  };
  // Overwriting a small file with a larger one splits the kernel's chain.
  put('uImage', dtb);
  put('sunxi.dtb', dtb);
  put('uImage', kernel);
  put('bootlogo.bmp', logo);
  for (const [version, files] of Object.entries(control)) {
    const to = join(at('tree'), 'opt/PROGRAM/control', version);
    mkdirSync(to, { recursive: true });
    for (const [file, data] of Object.entries(files)) writeFileSync(join(to, file), data);
  }
  mkdirSync(join(at('tree'), 'opt/config/mod'), { recursive: true });
  for (const version of software) mkdirSync(join(at('tree'), 'opt/PROGRAM/software', version), { recursive: true });
  if (forgeX !== undefined) {
    writeFileSync(join(at('tree'), 'opt/config/mod/version.txt'), forgeX);
    writeFileSync(join(at('tree'), 'opt/config/printer.cfg'), '');
  }
  run('mke2fs', '-q', '-t', 'ext4', '-b', String(block), '-d', at('tree'), at('ext'), '32M');
  const root = START.root / 512;
  const end = root + 32 * 2048;
  const head = table([START.boot / 512, root - 4, root - 3, root - 2, root - 1, root, end, end + 64], end + 100);
  const disk = new Uint8Array((end + 100) * 512);
  disk.set(head);
  disk.set(await Bun.file(at('fat')).bytes(), START.boot);
  disk.set(await Bun.file(at('ext')).bytes(), START.root);
  return disk;
}
const reader = (d: Uint8Array) => ({ read: async (o: number, l: number) => d.slice(o, o + l) });
const same = (a: Uint8Array | null | undefined, b: Uint8Array) => a !== null && a !== undefined && Buffer.compare(a, b) === 0;

for (const block of [1024, 4096]) {
  test.skipIf(missing.length > 0)(`boot files, ext4 blocks of ${block}`, async () => {
    const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`file-with-a-long-name-${i}`, new Uint8Array(1)]));
    const r = await readBootFiles(reader(await image(`b${block}`, block, {
      '2.2.3': { 'Mainboard-20220101.bin': dtb, 'Eboard-20220101.hex': dtb },
      // Newer than 2.2.3 only if compared as numbers.
      '2.2.10': { ...many, 'Mainboard-20230831.bin': main, 'Eboard-20231012.hex': eboard },
      '2.3.0': { 'Mainboard-20240101.bin': dtb },
    }, block === 1024 ? '1.4.2' : '<b>1.4</b>', block === 1024 ? ['5.2.0', 'log'] : ['5.1.9', '5.2.0'])));
    // Of two it is not known which one runs.
    expect(r.software).toBe(block === 1024 ? '5.2.0' : null);
    expect(r.forgeX).toBe(block === 1024 ? '1.4.2' : null);
    expect(r.startedOnce).toBe(true);
    expect(same(r.kernel, kernel)).toBe(true);
    expect(same(r.dtb, dtb)).toBe(true);
    expect(same(r.logo, logo)).toBe(true);
    expect(same(r.controllers?.mainboard, main)).toBe(true);
    expect(same(r.controllers?.eboard, eboard)).toBe(true);
  });
}

test.skipIf(missing.length > 0)('an image without controller firmware, and damaged ones', async () => {
  const disk = await image('none', 4096, {});
  const r = await readBootFiles(reader(disk));
  expect(r.controllers).toBeNull();
  expect(r.software).toBeNull();
  expect(r.startedOnce).toBe(false);
  const damage = async (at: number, length: number) => {
    const d = disk.slice();
    d.fill(0xff, at, at + length);
    return readBootFiles(reader(d)).then(() => 'read', (e: unknown) => (e as Error).message);
  };
  expect(await damage(START.root + 1024, 1024)).toContain('ext4');
  expect(await damage(START.boot, 512)).toContain('FAT');
  expect(await damage(START.boot + 512, 2048)).toMatch(/FAT|incomplete/);
  expect(await damage(2 * 512, 512)).toContain('partitions');
  // The boot ROM looks in two places, and takes nothing whose sum is wrong.
  expect(r.boot0).toBe(false);
  const starts = async (at: number, file: Uint8Array) => {
    const d = disk.slice();
    d.set(file, at * 512);
    return (await readBootFiles(reader(d))).boot0;
  };
  expect(await starts(256, boot0())).toBe(true);
  expect(await starts(256, boot0(32 * 512, 1))).toBe(false);
  expect(await starts(256, boot0(32 * 512 + 4))).toBe(false);
  expect(await starts(256, boot0(194 * 1024))).toBe(false);
  // One wrong byte in a file: U-Boot would not start the kernel, and QEMU would without a word.
  const at = (file: Uint8Array) => Buffer.from(disk).indexOf(Buffer.from(file.subarray(0, 512)));
  expect(await damage(at(kernel) + 300, 1)).toBe('The kernel in the boot partition is damaged');
  expect(await damage(at(kernel) + 13, 1)).toBe('The kernel in the boot partition is damaged');
  expect(await damage(at(dtb), 1)).toBe('The device tree in the boot partition is damaged');
});

test('an extent tree that leads back to itself ends', async () => {
  const block = 4096;
  const d = Buffer.alloc(block * 16);
  for (const [at, v] of [[0, 1000], [24, 2], [40, 1000]] as const) d.writeUInt32LE(v, 1024 + at);
  d.writeUInt16LE(0xef53, 1024 + 56);
  d.writeUInt16LE(256, 1024 + 88);
  d.writeUInt32LE(4, block + 8);
  const inode = 4 * block + 256;
  d.writeUInt16LE(0x4000, inode);
  d.writeUInt32LE(block, inode + 4);
  d.writeUInt32LE(0x80000, inode + 32);
  const node = (at: number, entries: number, depth: number, child: number) => {
    [0xf30a, entries, 0, depth].forEach((v, i) => d.writeUInt16LE(v, at + 2 * i));
    for (let i = 0; i < entries; i++) d.writeUInt32LE(child, at + 16 + i * 12);
  };
  node(inode + 40, 4, 3, 10);
  node(10 * block, 340, 2, 11);
  node(11 * block, 340, 1, 12);
  node(12 * block, 0, 0, 0);
  let reads = 0;
  const fs = await Ext4.open(async (o, l) => {
    if (++reads > 1000) throw new Error('no end');
    return new Uint8Array(d.subarray(o, o + l));
  }, 0);
  await expect(fs.list('/a')).rejects.toThrow('Damaged extent');

  // One node with 340 extents over the same whole file.
  const size = 32 * block;
  d.writeUInt32LE(size, inode + 4);
  node(inode + 40, 1, 1, 10);
  node(10 * block, 340, 0, 0);
  for (let i = 0; i < 340; i++) d.writeUInt16LE(32, 10 * block + 12 + i * 12 + 4);
  let bytes = 0;
  const twice = await Ext4.open(async (o, l) => {
    bytes += l;
    const out = new Uint8Array(l);
    out.set(d.subarray(o, o + l));
    return out;
  }, 0);
  await expect(twice.list('/a')).rejects.toThrow('Damaged extent');
  expect(bytes).toBeLessThan(3 * size);
});

test('an address outside of the disk is told as damage, whatever the reader of the disk makes of it', async () => {
  const block = 4096;
  const inode = 4 * block + 256;
  /** An ext4 file system with descriptors of 64 bytes and an empty root directory in block 10. */
  const made = (damage: (d: Buffer) => void) => {
    const d = Buffer.alloc(block * 16);
    for (const [at, v] of [[0, 1000], [24, 2], [40, 1000], [96, 0x80]] as const) d.writeUInt32LE(v, 1024 + at);
    for (const [at, v] of [[56, 0xef53], [88, 256], [254, 64]] as const) d.writeUInt16LE(v, 1024 + at);
    d.writeUInt32LE(4, block + 8);
    d.writeUInt16LE(0x4000, inode);
    d.writeUInt32LE(block, inode + 4);
    d.writeUInt32LE(0x80000, inode + 32);
    [0xf30a, 1, 4, 0].forEach((v, i) => d.writeUInt16LE(v, inode + 40 + 2 * i));
    d.writeUInt16LE(1, inode + 56);
    d.writeUInt32LE(10, inode + 60);
    d.writeUInt16LE(block, 10 * block + 4);
    damage(d);
    return d;
  };
  const exact = (d: Buffer) => async (o: number, l: number) => {
    if (!Number.isSafeInteger(o) || !Number.isSafeInteger(l) || o < 0 || l < 0) throw new Error(`read ${o} ${l}`);
    return Uint8Array.prototype.slice.call(d, o, o + l);
  };
  // An own image is a Blob: after its end there are no bytes.
  const blob = (d: Buffer) => async (o: number, l: number) => new Uint8Array(await new Blob([new Uint8Array(d)]).slice(o, o + l).arrayBuffer());
  const told = async (damage: (d: Buffer) => void, base = 0) => {
    const d = made(damage);
    const both = await Promise.all([exact(d), blob(d)].map((read) =>
      Ext4.open(read, base).then((fs) => fs.list('/')).then((names) => names.join() || 'empty', (e: unknown) => (e as Error).message)));
    expect(both[1]).toBe(both[0]!);
    return both[0];
  };
  const outside = 'Damaged address in the root partition';
  expect(await told(() => {})).toBe('empty');
  // Group descriptor: upper half of the address of the inode table.
  expect(await told((d) => d.writeUInt32LE(0xbadc0de, block + 40))).toBe(outside);
  expect(await told((d) => d.writeUInt32LE(2, block + 40))).toBe(outside);
  // Lower half: in the card, but after the end of the image.
  expect(await told((d) => d.writeUInt32LE(100_000, block + 8))).toBe('A file in the root partition has no extents');
  // Upper 16 bits of an extent, and of a node of the tree.
  expect(await told((d) => d.writeUInt16LE(0xffff, inode + 58))).toBe(outside);
  expect(await told((d) => { d.writeUInt16LE(1, inode + 46); d.writeUInt32LE(10, inode + 56); d.writeUInt16LE(0xffff, inode + 60); })).toBe(outside);
  // Superblock: size of a block and of a descriptor.
  for (const shift of [7, 21, 22, 32, 0xffffffff]) expect(await told((d) => d.writeUInt32LE(shift, 1024 + 24))).toBe('The root partition holds no ext4 file system');
  expect(await told((d) => d.writeUInt16LE(0, 1024 + 254))).toBe('The root partition holds no ext4 file system');
  // Partition table: the place of the partition.
  expect(await told(() => {}, 2 ** 63)).toBe(outside);
  await expect(openFat(exact(made(() => {})), 2 ** 63)).rejects.toThrow('Damaged address in the boot partition');
});

test.skipIf(missing.length > 0)('random damage ends soon, with an answer or a reason', async () => {
  const good = await image('fuzz', 4096, { '1.0': { 'Mainboard-1.bin': main, 'Eboard-1.hex': eboard } }, '1.4.2');
  let seed = 4711;
  const random = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
  const root = START.root;
  const ext = new DataView(good.buffer, root);
  const inodes = ext.getUint32(4096 + 8, true) * 4096;
  // FAT and its root, superblock, group descriptor, inodes, and the blocks that they name. The partition table has
  // checksums, which are compared before.
  const places: [number, number][] = [[START.boot, 64], [START.boot + 512, 300], [root + 1024, 264], [root + 4096, 64], [root + inodes, 40 * 256]];
  for (let n = 1; n < 40; n++) {
    const node = inodes + n * 256 + 40;
    if (ext.getUint16(node, true) === 0xf30a) places.push([root + ext.getUint32(node + 20, true) * 4096, 120]);
  }
  const odd: string[] = [];
  let answers = 0;
  for (let round = 0; round < 300; round++) {
    const undo: [number, number][] = [];
    for (let n = 1 + random(3); n > 0; n--) {
      const [at, length] = places[random(places.length)]!;
      const where = at + random(length);
      undo.unshift([where, good[where]!]);
      good[where] = [0, 1, 255, random(256)][random(4)]!;
    }
    let bytes = 0;
    try {
      await readBootFiles({ read: async (offset, length) => {
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) throw new Error(`read ${offset} ${length}`);
        bytes += length + 512;
        const out = new Uint8Array(length);
        out.set(good.subarray(offset, offset + length));
        return out;
      } });
      answers++;
    } catch (e) {
      if (!/partition/.test(String(e)) && !/^Error: (A boot file in the image|FAT12)/.test(String(e))) odd.push(String(e));
    }
    if (bytes > 400 * MIB) odd.push(`${bytes} bytes read`);
    for (const [where, value] of undo) good[where] = value;
  }
  expect([...new Set(odd)]).toEqual([]);
  expect(answers).toBeGreaterThan(20);
}, 30_000);
