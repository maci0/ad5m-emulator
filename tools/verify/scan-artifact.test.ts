// Plants invented vendor bytes in a directory and checks what the scanner reports.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, crc32, deflateRawSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { deriveOpenList, isCached } from './derive-open-blocks.ts';
import { addFile } from './gen-vendor-hashes.ts';
import { BLOCK_SIZE, emptySets, encodeHashList, HashIndex, parseOpenList } from './hash-list.ts';
import { parseReviewed, scanDirectory, type Reviewed, type ScanFinding } from './scan-artifact.ts';

/** Bytes that do not repeat or compress. */
function noise(size: number, seed: string): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i * 32 < size; i++) parts.push(createHash('sha256').update(`${seed}:${i}`).digest());
  return Buffer.concat(parts).subarray(0, size);
}

// Hex text compresses, so a compressed copy does not hold the plain bytes.
const vendor = Buffer.from(noise(BLOCK_SIZE * 601, 'vendor').toString('hex')).subarray(0, BLOCK_SIZE * 1200 + 700);
const kernel = noise(BLOCK_SIZE * 3, 'kernel');
const lateBlock = vendor.subarray(BLOCK_SIZE * 1100, BLOCK_SIZE * 1101);
const sets = emptySets();
addFile(sets, 'ota/firmwareExe', vendor);
addFile(sets, 'ota/uImage', kernel);
const list = encodeHashList(sets);
const index = new HashIndex(list);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-scan-'));
  mkdirSync(join(dir, 'site'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const report = (found: ScanFinding[]) => found.map((f) => `${f.severity} ${f.kind} ${f.path.split('/').pop()} ${f.detail}`);

/** Findings for one file. The noise in these tests has no file type; see below. */
async function scan(name: string, data: Uint8Array, hashes = index): Promise<string[]> {
  writeFileSync(join(dir, 'site', name), data);
  return report(await scanDirectory(join(dir, 'site'), hashes)).filter((f) => !f.includes(' file-type '));
}

async function types(name: string, data: Uint8Array, reviewed?: Reviewed): Promise<string[]> {
  writeFileSync(join(dir, 'site', name), data);
  const found = await scanDirectory(join(dir, 'site'), index, reviewed);
  rmSync(join(dir, 'site', name));
  return report(found);
}

function cli(...args: string[]): number {
  const script = join(import.meta.dir, 'scan-artifact.ts');
  return Bun.spawnSync(['bun', script, ...args], { timeout: 30_000, stderr: 'ignore' }).exitCode ?? -1; // null: timed out
}

describe('scan-artifact', () => {
  test('lists every block, including the padded tail', async () => {
    expect(sets.blocks.size).toBe(1201);
    expect(index.blockCount).toBe(1204);
  });

  test('finds one block at an odd offset', async () => {
    const data = Buffer.concat([noise(123, 'a'), vendor.subarray(0, BLOCK_SIZE), noise(55, 'b')]);
    expect(await scan('app.js', data)).toEqual(['fail block-4k app.js 1 blocks, first at offset 123']);
  });

  test('finds one block from late in a large file', async () => {
    const data = Buffer.concat([noise(5000, 'a'), lateBlock]);
    expect(await scan('app.wasm', data)).toEqual(['fail block-4k app.wasm 1 blocks, first at offset 5000']);
  });

  test('finds any 8,191 consecutive bytes', async () => {
    const start = BLOCK_SIZE * 700 + 1;
    expect(await scan('x', vendor.subarray(start, start + 8191))).toHaveLength(1);
  });

  test('finds a block in the third gzip member of a pack', async () => {
    const members = [noise(9000, 'a'), noise(9000, 'b'), Buffer.concat([noise(77, 'c'), lateBlock])].map((m) => gzipSync(m));
    expect(await scan('base.pack', Buffer.concat(members))).toEqual([
      'fail block-4k base.pack#gzip@0 1 blocks, first at offset 18077',
    ]);
    // The same behind bytes that are no gzip member.
    expect(await scan('base.pack', Buffer.concat([noise(50, 'd'), ...members]))).toEqual([
      'fail block-4k base.pack#gzip@50 1 blocks, first at offset 18077',
    ]);
  });

  test('sees archives that cross a member border, and content after the border', async () => {
    const inner = gzipSync(Buffer.concat([noise(3000, 'e'), lateBlock]));
    const pack = Buffer.concat([gzipSync(inner.subarray(0, 1500)), gzipSync(inner.subarray(1500))]);
    expect(await scan('base.pack', pack)).toEqual(['fail block-4k base.pack#gzip@0#gzip@0 1 blocks, first at offset 3000']);
    const zipped = zip('a.txt', lateBlock);
    const two = Buffer.concat([gzipSync(zipped.subarray(0, 900)), gzipSync(zipped.subarray(900))]);
    expect((await scan('base.pack', two)).join()).toMatch(/^fail block-4k a.txt|zip@0:a.txt 1 blocks/);
  });

  test('finds a block split over two gzip members', async () => {
    const pack = Buffer.concat([gzipSync(lateBlock.subarray(0, 1000)), gzipSync(lateBlock.subarray(1000))]);
    expect(await scan('base.pack', pack)).toHaveLength(1);
  });

  test('finds blocks in brotli, in the second zstd frame, in a truncated gzip, and nested', async () => {
    expect(await scan('a.br', brotliCompressSync(lateBlock))).toHaveLength(1);
    rmSync(join(dir, 'site', 'a.br'));
    expect(await scan('b.zst', Buffer.concat([zstdCompressSync(noise(99, 'a')), zstdCompressSync(lateBlock)]))).toHaveLength(1);
    rmSync(join(dir, 'site', 'b.zst'));
    expect(await scan('c.bin', gzipSync(Buffer.concat([lateBlock, noise(9000, 'z')])).subarray(0, 8000))).toHaveLength(1);
    rmSync(join(dir, 'site', 'c.bin'));
    const nested = await scan('d.bin', gzipSync(zstdCompressSync(lateBlock)));
    expect(nested.some((f) => f.includes('d.bin#gzip@0#zstd@0'))).toBe(true);
  });

  test('finds the zero-padded tail of a file in a disk image', async () => {
    const image = Buffer.concat([vendor.subarray(BLOCK_SIZE * 1200), Buffer.alloc(BLOCK_SIZE)]);
    expect(await scan('disk.bin', image)).toHaveLength(1);
  });

  test('GPL files give a notice', async () => {
    const found = await scan('uImage', kernel);
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((f) => f.startsWith('notice'))).toBe(true);
  });

  test('finds secrets and refuses streams it cannot read', async () => {
    expect(await scan('leak.txt', Buffer.from('-----BEGIN PRIVATE KEY-----\nabc\n'))).toEqual([
      'fail secret-string leak.txt private-key',
    ]);
    expect(await scan('broken.gz', noise(500, 'q'))).toContain('fail unchecked broken.gz cannot be decompressed');
  });

  test('exit codes: 0 clean, 1 found, 2 for a missing, empty or cut list and an empty directory', async () => {
    const hashes = join(dir, 'list.bin');
    const site = join(dir, 'site');
    writeFileSync(hashes, list);
    expect(cli(site, '--hashes', hashes)).toBe(2);
    writeFileSync(join(site, 'index.html'), '<p>clean</p>');
    writeFileSync(join(site, 'data.gz'), gzipSync(noise(20000, 'clean')));
    expect(cli(site, '--hashes', hashes)).toBe(0);
    expect(cli(site, '--hashes', join(dir, 'none.bin'))).toBe(2);
    writeFileSync(join(dir, 'empty.bin'), encodeHashList(emptySets()));
    expect(cli(site, '--hashes', join(dir, 'empty.bin'))).toBe(2);
    writeFileSync(join(dir, 'cut.bin'), list.subarray(0, list.length - 5));
    expect(cli(site, '--hashes', join(dir, 'cut.bin'))).toBe(2);
    writeFileSync(join(site, 'vendor.bin'), vendor);
    expect(cli(site, '--hashes', hashes)).toBe(1);
  });
});

/** crc_table and crc_braid_table (N=5, W=4) of zlib, computed from the polynomial. */
function zlibTables(): Buffer {
  const half = (b: number) => (b & 1 ? (b >>> 1) ^ 0xedb88320 : b >>> 1) >>> 0;
  const multiply = (a: number, b: number): number => {
    let p = 0;
    for (let m = 0x80000000; m; m >>>= 1, b = half(b)) if (a & m) p ^= b;
    return p >>> 0;
  };
  const squares = [0x40000000];
  while (squares.length < 32) squares.push(multiply(squares.at(-1)!, squares.at(-1)!));
  const power = (n: number): number => {
    let p = 0x80000000;
    for (let k = 0; n; n >>>= 1, k++) if (n & 1) p = multiply(squares[k]!, p);
    return p;
  };
  const words: number[] = [];
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = half(c);
    words.push(c);
  }
  for (let k = 0; k < 4; k++) {
    const p = power((5 * 4 + 3 - k) * 8);
    for (let i = 0; i < 256; i++) words.push(multiply((i << 24) >>> 0, p));
  }
  return Buffer.from(Uint32Array.from(words).buffer);
}

describe('open-source allowlist', () => {
  const here = (name: string) => join(import.meta.dir, name);
  const open = parseOpenList(readFileSync(here('open-blocks.tsv'), 'utf8'));
  const real = readFileSync(here('vendor-hashes.bin'));
  const tables = zlibTables();

  test('a zlib table passes with a notice, and fails without the allowlist', async () => {
    const wasm = Buffer.concat([Buffer.from('\0asm\x01\0\0\0'), tables]);
    expect(await scan('qemu.wasm', wasm, new HashIndex(real, open))).toEqual([
      'notice open-source qemu.wasm zlib 1.3.1 (Zlib), 1 blocks, first at offset 300',
    ]);
    expect(await scan('qemu.wasm', wasm, new HashIndex(real))).toEqual([
      'fail block-4k qemu.wasm 1 blocks, first at offset 300',
    ]);
  });

  test('the same table next to one vendor block fails', async () => {
    const both = emptySets();
    addFile(both, 'ota/firmwareExe', vendor);
    addFile(both, 'ota/libnim.so', tables.subarray(292, 292 + BLOCK_SIZE));
    const data = Buffer.concat([tables, lateBlock]);
    expect(await scan('qemu.wasm', data, new HashIndex(encodeHashList(both), open))).toEqual([
      `fail block-4k qemu.wasm 1 blocks, first at offset ${tables.length}`,
      'notice open-source qemu.wasm zlib 1.3.1 (Zlib), 1 blocks, first at offset 292',
    ]);
  });

  test('an entry without full evidence is rejected', () => {
    const text = readFileSync(here('open-blocks.tsv'), 'utf8');
    expect(() => parseOpenList(text.replace('\tZlib\t', '\t\t'))).toThrow('incomplete');
    expect(() => parseOpenList(text.replace('https://', 'file://'))).toThrow('incomplete');
  });

  const canDerive = isCached() && Bun.which('clang') !== null && Bun.which('llvm-objcopy') !== null;
  if (!canDerive) console.warn('skipped: open-blocks.tsv is not re-derived; needs clang, llvm-objcopy and a cached archive');
  test.skipIf(!canDerive)('open-blocks.tsv is reproduced from the upstream releases', async () => {
    expect(await deriveOpenList(new HashIndex(real))).toBe(readFileSync(here('open-blocks.tsv'), 'utf8'));
  });
});

function pngChunk(type: string, body: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type), body]);
  const [length, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(body.length);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** Encodes RGB or RGBA pixels, using every filter type in turn. */
function png(width: number, height: number, pixels: Buffer, channels: 3 | 4): Buffer {
  const stride = width * channels;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const filter = y % 5;
    const at = (row: number, i: number) => (row < 0 || i < 0 ? 0 : pixels[row * stride + i]!);
    const row = Buffer.alloc(stride + 1, filter);
    for (let i = 0; i < stride; i++) {
      const [a, b, c] = [at(y, i - channels), at(y - 1, i), i < channels ? 0 : at(y - 1, i - channels)];
      const near = [a, b, c].map((v) => Math.abs(a + b - c - v)) as [number, number, number];
      const paeth = near[0] <= near[1] && near[0] <= near[2] ? a : near[1] <= near[2] ? b : c;
      row[i + 1] = at(y, i) - [0, a, b, (a + b) >> 1, paeth][filter]!;
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, channels === 3 ? 2 : 6], 8);
  const chunks = [pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(Buffer.concat(rows))), pngChunk('IEND', Buffer.alloc(0))];
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), ...chunks]);
}

function zip(name: string, data: Buffer, method = 8, flags = 0): Buffer {
  const body = method === 8 ? deflateRawSync(data) : data;
  const header = Buffer.alloc(30);
  header.write('PK\x03\x04', 'latin1');
  header.set([20, 0, flags, 0, method, 0], 4);
  header.writeUInt32LE(body.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(name.length, 26);
  return Buffer.concat([header, Buffer.from(name), body]);
}

function glb(json: object, bin: Buffer): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(body.length);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
  };
  return Buffer.concat([Buffer.from('glTF\x02\0\0\0\0\0\0\0'), chunk('JSON', Buffer.from(JSON.stringify(json))), chunk('BIN\0', bin)]);
}

describe('file formats', () => {
  const [width, height] = [64, 40];
  const pixels = vendor.subarray(BLOCK_SIZE * 8, BLOCK_SIZE * 8 + width * height * 4);

  test('PNG: samples, and pictures the vendor stores as a bitmap or framebuffer', async () => {
    expect(await scan('a.png', png(width, height, pixels, 4))).toEqual([
      expect.stringMatching(/^fail block-4k a.png#png@0:samples \d+ blocks/),
    ]);
    // The same picture as RGB, made from the vendor's BGRA framebuffer or
    // bottom-up BGR bitmap.
    const opaque = Buffer.from(pixels).map((v, i) => (i % 4 === 3 ? 255 : v));
    const fromFrame = Buffer.alloc(width * height * 3);
    const fromBitmap = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const out = (y * width + x) * 3;
        const up = ((height - 1 - y) * width + x) * 3;
        for (let c = 0; c < 3; c++) {
          fromFrame[out + c] = opaque[(y * width + x) * 4 + 2 - c]!;
          fromBitmap[out + c] = pixels[up + 2 - c]!;
        }
      }
    }
    const stock = emptySets();
    addFile(stock, 'boot.img', opaque);
    addFile(stock, 'bootlogo.bmp', pixels.subarray(0, fromBitmap.length));
    const hashes = new HashIndex(encodeHashList(stock));
    expect((await scan('a.png', png(width, height, fromFrame, 3), hashes)).join()).toContain(':framebuffer ');
    expect((await scan('a.png', png(width, height, fromBitmap, 3), hashes)).join()).toContain(':bitmap ');
  });

  test('zip: deflated and stored entries, and encrypted ones fail', async () => {
    const two = Buffer.concat([zip('a.txt', Buffer.from('clean')), zip('c.txt', lateBlock)]);
    expect((await types('a.zip', two)).join()).toContain('a.zip#zip@');
    expect((await types('a.zip', zip('x.webp', Buffer.from('RIFF0000WEBPVP8 '), 0))).join()).toContain('WebP, cannot be looked into');
    expect((await types('a.zip', zip('c.txt', lateBlock, 8, 1))).join()).toContain('is encrypted');
    expect((await types('a.zip', zip('c.txt', Buffer.from('x'), 14))).join()).toContain('method 14');
  });

  test('WOFF2 tables and base64 in scripts', async () => {
    const body = brotliCompressSync(lateBlock);
    const head = Buffer.alloc(48);
    head.write('wOF2\0\x01\0\0', 'latin1');
    head.writeUInt16BE(1, 12);
    head.writeUInt32BE(body.length, 20);
    const directory = Buffer.from([0x01, 0xa0, 0x00]); // head table, 4,096 bytes
    expect(await types('f.woff2', Buffer.concat([head, directory, body]))).toEqual([
      'fail block-4k f.woff2#woff2:tables 1 blocks, first at offset 0',
    ]);
    const script = Buffer.from(`const a = "${lateBlock.toString('base64')}";`);
    expect((await types('a.js', script)).join()).toContain('a.js#base64@11 1 blocks');
  });

  test('GLB: plain buffers, embedded images and unknown compression', async () => {
    expect((await types('a.glb', glb({ buffers: [{}] }, lateBlock))).join()).toContain('fail block-4k a.glb');
    const image = Buffer.from('RIFF0000WEBPVP8 ');
    const withImage = glb({ bufferViews: [{ buffer: 0, byteLength: image.length }], images: [{ bufferView: 0 }] }, image);
    expect((await types('a.glb', withImage)).join()).toContain('a.glb#glb:image0 WebP, cannot be looked into');
    const draco = glb({ extensionsUsed: ['KHR_draco_mesh_compression'] }, Buffer.alloc(4));
    expect((await types('a.glb', draco)).join()).toContain('KHR_draco_mesh_compression');
  });

  const encoder = join(import.meta.dir, '../../web/node_modules/meshoptimizer/meshopt_encoder.js');
  test.skipIf(!existsSync(encoder))('GLB: meshopt streams', async () => {
    const { MeshoptEncoder } = (await import(encoder)) as {
      MeshoptEncoder: { ready: Promise<void>; encodeVertexBuffer(d: Uint8Array, count: number, size: number): Uint8Array };
    };
    await MeshoptEncoder.ready;
    const coded = Buffer.from(MeshoptEncoder.encodeVertexBuffer(lateBlock, BLOCK_SIZE / 16, 16));
    const view = { buffer: 0, byteLength: coded.length, byteStride: 16, count: BLOCK_SIZE / 16, mode: 'ATTRIBUTES' };
    const json = { bufferViews: [{ buffer: 1, byteLength: BLOCK_SIZE, extensions: { EXT_meshopt_compression: view } }] };
    expect(await types('a.glb', glb(json, coded))).toEqual([
      'fail block-4k a.glb#glb:meshopt 1 blocks, first at offset 0',
    ]);
  });

  test('a file it cannot look into fails unless its hash is reviewed', async () => {
    const webp = Buffer.from('RIFF0000WEBPVP8 test');
    expect(await types('a.webp', webp)).toEqual(['fail file-type a.webp WebP, cannot be looked into']);
    expect(await types('a.dat', noise(100, 'q'))).toEqual(['fail file-type a.dat unknown file type, cannot be looked into']);
    const row = `${createHash('sha256').update(webp).digest('hex')}\ta.webp\tbake.py\tGPL-2.0-or-later`;
    const reviewed = parseReviewed(`# note\nsha256\tname\torigin\tlicence\n${row}\n`);
    expect(await types('a.webp', webp, reviewed)).toEqual([
      'notice file-type a.webp WebP, reviewed: bake.py, GPL-2.0-or-later',
    ]);
    expect(() => parseReviewed('sha256\tname\torigin\tlicence\nabc\ta\tb\tc')).toThrow('incomplete');
    expect(await types('index.html', Buffer.from('<p>clean</p>'))).toEqual([]);
  });
});
