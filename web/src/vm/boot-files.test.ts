// SPDX-License-Identifier: GPL-2.0-or-later
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { table } from '../disk/test-image';
import { Ext4, readBootFiles } from './boot-files';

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
const main = pattern(38_812, 4);
const eboard = pattern(94_590, 5);

/** `block` sets the ext4 block size; `control` the package directories. */
async function image(name: string, block: number, control: Record<string, Record<string, Uint8Array>>, forgeX?: string) {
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
    }, block === 1024 ? '1.4.2' : '<b>1.4</b>')));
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
});
