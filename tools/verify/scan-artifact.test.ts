// Plants invented vendor bytes in a directory and checks what the scanner reports.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, crc32, deflateRawSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { AD5M_TWIN_STATE_SIZE, Ad5mTwinStateLayout } from '../../web/src/twin/layout.gen.ts';
import { depositionRecords, encodeDepositions } from '../../web/src/twin/deposition-file.ts';
import { encodeRecord, encodeRect, type TraceTag } from '../../web/src/twin/trace-records.ts';
import { encodeFrame, FrameType } from '../bridge/protocol.ts';
import { deriveOpenList, isCached } from './derive-open-blocks.ts';
import { addBootArea, addFile, isScreenFile } from './gen-vendor-hashes.ts';
import { BLOCK_SIZE, emptySets, encodeHashList, HashIndex, parseOpenList } from './hash-list.ts';
import { parseApproved, parseReviewed, scanDirectory, type Approved, type Reviewed, type ScanFinding } from './scan-artifact.ts';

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
  return Bun.spawnSync(['bun', script, ...args], { timeout: 60_000, stderr: 'ignore' }).exitCode ?? -1; // null: timed out
}

test('many false starts of zlib data do not fill the memory', () => {
  writeFileSync(join(dir, 'site', 'false.txt'), Buffer.alloc(1_200_000, Buffer.from([0x78, 0x9c, 0xff])));
  const p = Bun.spawnSync(['bun', join(import.meta.dir, 'scan-artifact.ts'), join(dir, 'site')], { timeout: 60_000, stdout: 'ignore', stderr: 'ignore' });
  expect(p.exitCode).toBe(1); // no known file type
  expect(p.resourceUsage.maxRSS).toBeLessThan(600e6); // was 1480 MB, and 22 GB for the archive with the native QEMU
}, 60_000);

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
    expect(await scan('c.bin', gzipSync(Buffer.concat([lateBlock, noise(9000, 'z')])).subarray(0, 8000))).toEqual([
      expect.stringMatching(/^fail block-4k c.bin#gzip@0 1 blocks/), 'fail unchecked c.bin cut off or damaged',
    ]);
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

  test('finds blocks in hex dumps and in lists of byte values', async () => {
    const hex = lateBlock.toString('hex');
    const list = [...lateBlock];
    const c = list.map((b) => `0x${b.toString(16)}`);
    for (const text of [hex, `x="${hex}"`, `f${hex}`, hex.replace(/.{2}/g, '$& '), hex.toUpperCase().replace(/.{64}/g, '$&\\n'), `[${list.join(',')}]`, `{${c.join(', ')}}`]) {
      const found = await scan('a.js', Buffer.from(text));
      expect([text.slice(0, 40), found.some((f) => f.startsWith('fail block-4k'))]).toEqual([text.slice(0, 40), true]);
    }
    expect(await scan('a.js', Buffer.from(noise(20000, 'n').toString('hex')))).toEqual([]);
  });

  test('finds blocks in dumps with offsets, in nested and signed lists, and in hex with separators', async () => {
    const rows = Array.from({ length: BLOCK_SIZE / 16 }, (_, i) => lateBlock.subarray(i * 16, i * 16 + 16));
    const at = (i: number, digits = 8) => (i * 16).toString(16).padStart(digits, '0');
    const pairs = (b: Uint8Array) => [...b].map((v) => v.toString(16).padStart(2, '0'));
    const chars = (b: Uint8Array) => Buffer.from(b).toString('latin1');
    for (const [form, text] of Object.entries({
      xxd: rows.map((b, i) => `${at(i)}: ${b.toString('hex').replace(/.{4}/g, '$& ')} ${chars(b)}`).join('\n'),
      'hexdump -C': rows.map((b, i) => `${at(i)}  ${pairs(b.subarray(0, 8)).join(' ')}  ${pairs(b.subarray(8)).join(' ')}  |${chars(b)}|`).join('\n'),
      'od -t x1': rows.map((b, i) => `${(i * 16).toString(8).padStart(7, '0')} ${pairs(b).join(' ')}`).join('\n'),
      'nested list': JSON.stringify(rows.map((b) => [...b])),
      'signed list': `[${new Int8Array(kernel.subarray(0, BLOCK_SIZE)).join(',')}]`,
      'C with suffix': [...lateBlock].map((v) => `0x${v.toString(16)}u`).join(', '),
      colons: pairs(lateBlock).join(':'),
      dashes: pairs(lateBlock).join('-'),
    })) {
      const found = await scan('a.txt', Buffer.from(`before\n${text}\nafter`));
      expect([form, found.some((f) => f.includes(' block-4k '))]).toEqual([form, true]);
    }
  });

  test('finds text and bytes in strings with escapes', async () => {
    const lines = vendor.toString().replace(/.{61}/g, '$&\n\t"é"\\');
    const text = Buffer.from(lines).subarray(0, BLOCK_SIZE * 5);
    const short = Buffer.from('#!/bin/sh\necho "a short script"\n'.repeat(3));
    const own = emptySets();
    addFile(own, 'ota/start.sh', text);
    addFile(own, 'ota/short.sh', short);
    addFile(own, 'ota/firmwareExe', kernel);
    const hashes = new HashIndex(encodeHashList(own));
    const js = (s: string, quote: string) => quote + s.replace(/[\\\n\t\0\r"'`]/g, (c) => ({ '\n': '\\n', '\t': '\\t', '\0': '\\0', '\r': '\\r' })[c] ?? `\\${c}`) + quote;
    const ascii = (s: string) => s.replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const bytes = JSON.stringify(kernel.toString('latin1')).replace(/[^ -~]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
    for (const [form, content] of Object.entries({
      JSON: JSON.stringify({ sources: ['it\'s', text.toString()] }),
      'JSON in JSON': JSON.stringify(JSON.stringify({ file: text.toString() })),
      'ASCII only': ascii(JSON.stringify(text.toString())),
      double: `var a="it's",e=${js(text.toString(), '"')};`,
      single: `var e=${js(text.toString(), "'")};`,
      template: `var e=${js(text.toString(), '`')};`,
      'whole short file': `var e=${JSON.stringify(short.toString())};`,
      bytes: `var e=${bytes};`,
    })) {
      const found = await scan('a.js', Buffer.from(content), hashes);
      expect([form, found.some((f) => /^fail (block-4k|file) a\.js#string@/.test(f))]).toEqual([form, true]);
    }
    // Escapes that are none, and many of them, neither stop the scan nor count as nested too deep.
    expect(await scan('a.js', Buffer.from(`x="${'\\\\'.repeat(999)}\\u{ffffff}\\u12\\xz${'"\\"'.repeat(99)}`), hashes)).toEqual([]);
  });

  test('finds Wi-Fi credentials and keys in every form that a program writes', async () => {
    const hex = '0123456789abcdef'.repeat(4);
    for (const [text, name] of [
      [`network={\n\tpsk=${hex}\n}`, 'wpa-psk'], ['psk="long secret"', 'wpa-psk'], ['const c = "psk=\\"geheim1234\\"\\n";', 'wpa-psk'],
      ['wpa_passphrase=geheim1234\n', 'wpa-passphrase'], ['wpa_passphrase=my long secret\n', 'wpa-passphrase'], ['x\nssid=HomeNet\n', 'wifi-ssid'], ['ssid=My Home\n', 'wifi-ssid'], ['"ssid=\\"HomeNet\\"\\n"', 'wifi-ssid'],
      ['-----BEGIN PGP PRIVATE KEY BLOCK-----', 'private-key'], ['-----BEGIN RSA PRIVATE KEY-----', 'private-key'],
    ] as const) expect([text, ...(await scan('a.txt', Buffer.from(text)))]).toEqual([text, `fail secret-string a.txt ${name}`]);
    for (const text of ['ssid=\\"%s\\"', 'wpa_passphrase=%s', 'wpa_passphrase=\0wpa_psk=\0', 'x\nssid=AD5M-Twin\n', `psk=${hex}0`, 'ssid=ssid, psk=psk', '-----BEGIN PUBLIC KEY-----']) {
      expect([text, ...(await scan('a.txt', Buffer.from(text)))]).toEqual([text]);
    }
  });

  test('a path of the build computer fails, known examples pass', async () => {
    const fail = (name: string) => [`fail secret-string ${name} build-path`];
    for (const path of ['/home/builder/src/a.c', '/Users/jo.doe/a.c', '-I/home/x/include', '/home/user/src/a.c', '/home/alex/src/a.c', '/home/web_user2/a', '/home/builder']) {
      expect([path, ...(await scan('a.wasm.txt', Buffer.from(`x\0/home/web_user/\0${path}\0`)))]).toEqual([path, ...fail('a.wasm.txt')]);
    }
    const known = ["'/home/web_user'", '/home/web_user/x', '/home/guido/foobar.txt', 'destpath = /home/alex/', '/home/alex/home/guido/datafile.txt', '/home/user/data/dir/', '/home/user/.ssh/id_dsa', '/home/', 'at home/page/x'];
    expect(await scan('a.wasm.txt', Buffer.from(known.join('\n')))).toEqual([]);
    expect(await scan('a.gz', gzipSync('/home/builder/src/a.c'))).toEqual(fail('a.gz#gzip@0'));
  });

  test('only the exact format string is not a network name', async () => {
    expect(await scan('a.txt', Buffer.from('P2P ssid="%s" freq=%d\n\tssid="%s"\n'))).toEqual([]);
    for (const value of ['%s-guest', 'x%s', '%s%s', '%d', '%s ', ' %s', 'backhaul']) {
      expect([value, ...(await scan('a.txt', Buffer.from(`ssid="%s"\nssid="${value}"\n`)))]).toEqual([value, 'fail secret-string a.txt wifi-ssid']);
    }
  });

  test('a link without a target fails and does not stop the scan', async () => {
    symlinkSync('nowhere', join(dir, 'site', 'gone'));
    expect(await scan('x.bin', lateBlock)).toEqual([
      'fail unchecked gone link without a target',
      'fail block-4k x.bin 1 blocks, first at offset 0',
    ]);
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

describe('boot area', () => {
  const PARTS = ['boot0', 'boot0-backup', 'toc1', 'toc1-backup', 'env', 'env-redund'];
  // SHA-256 of the stock parts, as in tools/bootchain/build.sh.
  const STOCK = ['f9397c286a0faba8', '9345c28b17c90b99', '8f6d733683e8e3bb', '6c8985dc584a5078'];
  const real = readFileSync(join(import.meta.dir, 'vendor-hashes.bin'));

  test('every part but the generated record is listed, and a wrong hash is refused', async () => {
    const parts = ['sdmmc_arg', ...PARTS].map((name, i) => ({ name, data: noise(BLOCK_SIZE + 512 * i + 124, name) }));
    let at = 0;
    const layout = parts.map(({ name, data }) => {
      const e = { name, file: 'boot-area.bin', file_offset: at, sector: 0, size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
      at += data.length;
      return e;
    });
    writeFileSync(join(dir, 'boot-area.bin'), Buffer.concat(parts.map((p) => p.data)));
    writeFileSync(join(dir, 'layout.json'), JSON.stringify(layout));
    const listed = emptySets();
    expect(addBootArea(listed, dir)).toEqual(PARTS);
    addFile(listed, 'ota/firmwareExe', vendor);
    const hashes = new HashIndex(encodeHashList(listed));
    for (const { name, data } of parts) {
      const found = await scan('disk.gz', gzipSync(Buffer.concat([noise(77, 'x'), data, noise(99, 'y')])), hashes);
      expect(found.some((f) => f.startsWith('fail block-4k'))).toBe(name !== 'sdmmc_arg');
    }
    layout[1]!.sha256 = '0'.repeat(64);
    writeFileSync(join(dir, 'layout.json'), JSON.stringify(layout));
    expect(() => addBootArea(listed, dir)).toThrow('boot0 has a wrong SHA-256');
  });

  test('the committed list holds boot0, both TOC1 packages and the stock environment', () => {
    for (const sha of STOCK) expect(real.includes(Buffer.from(sha, 'hex'))).toBe(true);
  });

  const area = process.env.AD5M_BOOT_AREA;
  if (!area) console.warn('skipped: no stock boot parts planted; set AD5M_BOOT_AREA to the output of tools/bootchain/build.sh');
  test.skipIf(!area)('each stock part fails, as a file and inside a published pack', async () => {
    const layout = JSON.parse(readFileSync(join(area!, 'layout.json'), 'utf8')) as { name: string; file: string; file_offset: number; size: number }[];
    const hashes = new HashIndex(real, parseOpenList(readFileSync(join(import.meta.dir, 'open-blocks.tsv'), 'utf8')));
    for (const name of PARTS) {
      const e = layout.find((l) => l.name === name)!;
      const part = readFileSync(join(area!, e.file)).subarray(e.file_offset, e.file_offset + e.size);
      expect([name, ...(await scan('part.bin', part, hashes))].join()).toContain('fail file part.bin whole file');
      const pack = gzipSync(Buffer.concat([noise(501, 'x'), part, noise(501, 'y')]));
      expect([name, ...(await scan('part.bin', pack, hashes))].join()).toContain('fail block-4k part.bin#gzip@0');
    }
  }, 60_000);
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
  }, 600_000);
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
  const file = Buffer.concat([Buffer.from('glTF\x02\0\0\0\0\0\0\0'), chunk('JSON', Buffer.from(JSON.stringify(json))), chunk('BIN\0', bin)]);
  file.writeUInt32LE(file.length, 8);
  return file;
}

/** A font with one table that says to be 4,096 bytes long, and what comes after its compressed data. */
function woff2(table: Buffer, after = Buffer.alloc(0), counted = 0): Buffer {
  const body = brotliCompressSync(table);
  const head = Buffer.alloc(48);
  head.write('wOF2\0\x01\0\0', 'latin1');
  head.writeUInt16BE(1, 12);
  head.writeUInt32BE(body.length + counted, 20);
  return Buffer.concat([head, Buffer.from([0x01, 0xa0, 0x00]), body, after]);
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

  test('PNG: rows below the picture fail', async () => {
    const more = png(width, height, pixels, 4);
    more.writeUInt32BE(height - 30, 20);
    more.writeUInt32BE(crc32(more.subarray(12, 29)), 29);
    expect(await types('a.png', more)).toEqual(['fail unchecked a.png png@0: PNG holds more than its picture']);
  });

  test('zip: deflated and stored entries, and encrypted ones fail', async () => {
    const two = Buffer.concat([zip('a.txt', Buffer.from('clean')), zip('c.txt', lateBlock)]);
    expect((await types('a.zip', two)).join()).toContain('a.zip#zip@');
    expect((await types('a.zip', zip('x.webp', Buffer.from('RIFF0000WEBPVP8 '), 0))).join()).toContain('WebP, cannot be looked into');
    expect((await types('a.zip', zip('c.txt', lateBlock, 8, 1))).join()).toContain('is encrypted');
    expect((await types('a.zip', zip('c.txt', Buffer.from('x'), 14))).join()).toContain('method 14');
  });

  test('WOFF2 tables and base64 in scripts', async () => {
    expect(await types('f.woff2', woff2(lateBlock))).toEqual([
      'fail block-4k f.woff2#woff2:tables 1 blocks, first at offset 0',
    ]);
    const script = Buffer.from(`const a = "${lateBlock.toString('base64')}";`);
    expect((await types('a.js', script)).join()).toContain('a.js#base64@11 1 blocks');
  });

  test('WOFF2: data behind the tables, and tables of another size', async () => {
    const [clean, hidden] = [Buffer.alloc(BLOCK_SIZE, 'harmless '), brotliCompressSync(lateBlock)];
    expect(await types('f.woff2', woff2(clean))).toEqual([]);
    expect(await types('f.woff2', woff2(clean, Buffer.alloc(3)))).toEqual([]);
    for (const counted of [0, hidden.length]) {
      expect(await types('f.woff2', woff2(clean, hidden, counted))).toEqual(['fail unchecked f.woff2 woff2: WOFF2 has other data behind its tables']);
    }
    expect(await types('f.woff2', woff2(clean.subarray(1)))).toEqual(['fail unchecked f.woff2 woff2: WOFF2 has 4095 bytes of tables instead of 4096']);
  });

  test('base64 in lines, joined strings, after a letter, in packed text and in an executable', async () => {
    const text = lateBlock.toString('base64');
    const lines = text.match(/.{1,76}/g)!;
    const elf = Buffer.concat([Buffer.from('\x7fELF\x01\0'), Buffer.from(`x="${text}"\0`)]);
    for (const [name, data] of [
      ['a.txt', lines.join('\n')], ['a.txt', lines.join('\r\n')], ['a.js', `"${lines.join('\\n')}"`], ['a.js', lines.map((l) => `"${l}"`).join(' +\n  ')],
      ['a.js', `"q${text}"`], ['a.js.gz', gzipSync(`"${text}"`)], ['a.js.br', brotliCompressSync(Buffer.from(`"${text}"`))], ['exe', elf],
    ] as const) {
      expect((await types(name, Buffer.from(data))).join()).toMatch(/fail block-4k .*#base64@\S+ 1 blocks/);
    }
    expect(await types('a.txt', Buffer.from('A line of plain words that says nothing of note.\n'.repeat(400)))).toEqual([]);
  });

  test('executables of macOS and Windows are looked into like those of Linux', async () => {
    const pe = (at: number) => { const d = Buffer.alloc(256); d.write('MZ'); d.writeUInt32LE(at, 60); d.write('PE', 128); return d; };
    for (const head of [Buffer.from('cffaedfe0c000001', 'hex'), Buffer.from('cffaedfe07000001', 'hex'), pe(128)]) {
      expect(await types('exe', head)).toEqual([]);
      const zlib = await types('exe', Buffer.concat([head, deflateSync(lateBlock), Buffer.alloc(9)]));
      expect(zlib.join()).toMatch(/^fail block-4k exe#zlib@\d+ 1 blocks/);
    }
    const unknown = ['fail file-type exe unknown file type, cannot be looked into'];
    for (const bad of [pe(129), pe(0xffffffff), pe(128).subarray(0, 60), Buffer.from('cffaedfe0b000001', 'hex')]) expect(await types('exe', bad)).toEqual(unknown);
  });

  test('zlib streams inside other files are decoded, xz and bzip2 streams fail', async () => {
    const inElf = (data: Uint8Array) => Buffer.concat([Buffer.from('\x7fELF\x01\0'), data, Buffer.alloc(9)]);
    for (const level of [1, 6, 9]) {
      expect(await types('exe', inElf(deflateSync(lateBlock, { level })))).toEqual(['fail block-4k exe#zlib@6 1 blocks, first at offset 0']);
    }
    // printf '' | xz, and the start of any bzip2 file.
    expect(await types('exe', inElf(Buffer.from('fd377a585a000004e6d6b446', 'hex')))).toEqual(['fail unchecked exe xz@6 cannot be looked into']);
    expect(await types('exe', inElf(Buffer.from('BZh91AY&SY')))).toEqual(['fail unchecked exe bzip2@6 cannot be looked into']);
    // Programs that handle the formats hold the bare magic.
    expect(await types('exe', inElf(Buffer.from('fd377a585a00000000000000425a68', 'hex')))).toEqual([]);
  });

  test('zlib streams with a small window, cut off or with a wrong checksum are decoded', async () => {
    const wrong = deflateSync(vendor);
    wrong[wrong.length - 1]! ^= 1;
    const streams = { ...Object.fromEntries([9, 10, 11, 12, 13, 14].map((windowBits) => [windowBits, deflateSync(vendor, { windowBits })])), cut: deflateSync(vendor).subarray(0, -400), wrong };
    for (const [form, stream] of Object.entries(streams)) {
      const found = await scan('a.wasm', Buffer.concat([Buffer.from('\0asm'), stream]));
      expect([form, found.some((f) => f.startsWith('fail block-4k a.wasm#zlib@4'))]).toEqual([form, true]);
    }
  });

  test('a file that only starts like a container fails', async () => {
    const flags = gzipSync(lateBlock);
    flags[3] = 0xe0;
    const version = zip('c.txt', lateBlock);
    version[4] = 99;
    const body = png(8, 8, noise(256, 'p'), 4).subarray(8);
    for (const [name, data] of [
      ['a.bin', flags], ['a.bin', Buffer.concat([Buffer.from('28b52ffd', 'hex'), noise(9000, 'z')])], ['a.zip', version],
      ['a.png', Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('tEXt', Buffer.from('a\0b')), body])],
    ] as const) {
      expect((await types(name, data)).join()).toContain('cannot be decompressed');
    }
  });

  test('source text with comments in GB18030 is text, other bytes are not', async () => {
    const line = Buffer.from('int a = 1; /* \xd6\xd0\xce\xc4 */\r\n', 'latin1');
    const code = Buffer.concat(Array.from({ length: 50 }, () => line));
    expect(await types('a.c', code)).toEqual([]);
    expect((await types('a.c', Buffer.concat([code, lateBlock]))).join()).toContain('fail block-4k');
    for (const extra of [Buffer.from([0]), Buffer.from([1]), Buffer.from([0xff, 0xff]), Buffer.alloc(800, line.subarray(14, 18))]) {
      expect((await types('a.c', Buffer.concat([code, extra]))).join()).toContain('unknown file type');
    }
  });

  test('a damaged part behind a good one fails', async () => {
    const at = (data: Buffer, offset: number, value: number) => {
      const copy = Buffer.from(data);
      copy[offset] = value;
      return copy;
    };
    const [text, inside] = [Buffer.from('our own text\n'.repeat(99)), vendor.subarray(0, BLOCK_SIZE * 3)];
    const [first, second] = [gzipSync(text), gzipSync(inside)];
    expect(await types('ok.gz', Buffer.concat([first, first]))).toEqual([]);
    for (const offset of [0, 3, 12]) expect(await types('a.gz', at(Buffer.concat([first, second]), first.length + offset, 0xff))).toEqual([`fail unchecked a.gz not a compressed stream from byte ${first.length} on`]);
    const frame = Buffer.from(zstdCompressSync(text));
    expect(await types('a.zst', at(Buffer.concat([frame, zstdCompressSync(inside)]), frame.length, 0))).toEqual([`fail unchecked a.zst not a compressed stream from byte ${frame.length} on`]);

    /** Two deflated entries and the list of both. */
    const entries = [text, inside].map((data, i) => {
      const packed = deflateRawSync(data);
      const local = Buffer.alloc(30);
      [[0, 0x04034b50], [14, crc32(data)], [18, packed.length], [22, data.length]].forEach(([o, v]) => local.writeUInt32LE(v!, o));
      [[4, 20], [8, 8], [26, 1]].forEach(([o, v]) => local.writeUInt16LE(v!, o));
      return Buffer.concat([local, Buffer.from(String(i)), packed]);
    });
    const start = entries[0]!.length;
    const names = [0, start].map((offset, i) => {
      const row = Buffer.alloc(47, String(i));
      row.fill(0, 4, 46);
      row.writeUInt32LE(0x02014b50);
      row.writeUInt16LE(1, 28);
      row.writeUInt32LE(offset, 42);
      return row;
    });
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(2, 10);
    end.writeUInt32LE(start + entries[1]!.length, 16);
    const zip = Buffer.concat([...entries, ...names, end]);
    expect(await types('ok.zip', zip)).toEqual(['fail block-4k ok.zip#zip@' + `${start}:1 3 blocks, first at offset 0`]);
    // The signature, the version, the length of the name, the name.
    for (const offset of [0, 4, 27, 30]) expect(await types('a.zip', at(zip, start + offset, offset === 30 ? 1 : 0xff))).toEqual(['fail unchecked a.zip zip entry 1 is damaged']);
    expect(await types('a.zip', at(zip, zip.length - 22, 0))).toContain('fail unchecked a.zip zip has no list of entries');
  });

  test('a zip entry behind a gzip member with a wrong checksum is decoded', async () => {
    const damaged = gzipSync('harmless '.repeat(500));
    damaged[damaged.length - 1]! ^= 1;
    expect((await types('a.bin', Buffer.concat([damaged, zip('c.txt', lateBlock)]))).join()).toContain(':c.txt 1 blocks');
  });

  test('GLB: plain buffers, embedded images and unknown compression', async () => {
    expect((await types('a.glb', glb({ buffers: [{}] }, lateBlock))).join()).toContain('fail block-4k a.glb');
    const image = Buffer.from('RIFF0000WEBPVP8 ');
    const withImage = glb({ bufferViews: [{ buffer: 0, byteLength: image.length }], images: [{ bufferView: 0 }] }, image);
    expect((await types('a.glb', withImage)).join()).toContain('a.glb#glb:image0 WebP, cannot be looked into');
    const outside = glb({ bufferViews: [{ buffer: 0, byteLength: image.length }, { buffer: 0, byteOffset: 900, byteLength: 16 }], images: [{ bufferView: 1 }] }, image);
    expect((await types('a.glb', outside)).join()).toContain('GLB has a view outside its data');
    expect((await types('a.glb', withImage.subarray(0, -1))).join()).toContain('GLB has another length than it says');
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
    // Beside a stream that decodes, one that no view names.
    const clean = Buffer.from(MeshoptEncoder.encodeVertexBuffer(Buffer.alloc(BLOCK_SIZE, 1), BLOCK_SIZE / 16, 16));
    const other = { bufferViews: [{ buffer: 1, byteLength: BLOCK_SIZE, extensions: { EXT_meshopt_compression: { ...view, byteLength: clean.length } } }] };
    expect(await types('a.glb', glb(other, clean))).toEqual([]);
    expect(await types('a.glb', glb(other, Buffer.concat([clean, coded])))).toEqual([
      `fail unchecked a.glb glb: GLB has data that no view names, from byte ${clean.length} on`,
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

describe('a file that is accepted as a whole', () => {
  const file = Buffer.concat([Buffer.from('\xfd7zXZ\0', 'latin1'), vendor.subarray(0, BLOCK_SIZE * 3)]);
  const accepted = new Map([[createHash('sha256').update(file).digest('hex'), 'one decision']]);
  const run = async (files: Record<string, Uint8Array>, list = accepted) => {
    for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, 'site', name), data);
    const found = report(await scanDirectory(join(dir, 'site'), index, undefined, undefined, list));
    for (const name of Object.keys(files)) rmSync(join(dir, 'site', name));
    return found;
  };

  test('it is told, whatever its name, and all beside it is scanned', async () => {
    expect(await run({ 'a.tgz': file, 'b.bin': file })).toEqual(['notice accepted a.tgz one decision', 'notice accepted b.bin one decision']);
    const found = await run({ 'a.tgz': file, 'c.txt': vendor });
    expect(found[0]).toBe('notice accepted a.tgz one decision');
    expect(found).toContain('fail file c.txt whole file');
  });

  test('one changed byte, more bytes, or the same file inside another one is not accepted', async () => {
    const changed = Buffer.from(file);
    changed[changed.length - 1]! ^= 1;
    for (const data of [changed, Buffer.concat([file, Buffer.from('x')]), gzipSync(file)]) {
      const found = await run({ 'a.tgz': data });
      expect(found.join()).not.toContain('accepted');
      expect(found.some((f) => f.startsWith('fail block-4k'))).toBe(true);
    }
    expect((await run({ 'a.tgz': file }, new Map())).some((f) => f.startsWith('fail'))).toBe(true);
  });
});

describe('approved screen recordings', () => {
  const FRAME = 800 * 480 * 4;
  /** Any tag and flags, valid or not. */
  const record = (tag: number, payload: Uint8Array, flags = 0) => {
    const out = Buffer.from(encodeRecord(tag as TraceTag, payload));
    out[1] = flags;
    return out;
  };
  const rect = (w: number, h: number, rgba: Uint8Array) => record(5, encodeRect({ x: 0, y: 0, w, h, rgba }));
  /** BGRA to RGBA, or back. */
  const swap = (d: Buffer) => Buffer.from(d).map((_, i) => d[i % 4 === 3 ? i : i - (i % 4) + 2 - (i % 4)]!);

  // Two frames of invented artwork, stored as the stock start screens are.
  const screen = Buffer.concat([noise(FRAME, 'art'), noise(FRAME, 'art2')]);
  const stock = emptySets();
  addFile(stock, 'ota/start.img', screen);
  addFile(stock, 'ota/firmwareExe', vendor);
  const hashes = new HashIndex(encodeHashList(stock));
  const startScreen = rect(800, 480, swap(screen.subarray(0, FRAME)));
  const planted = Buffer.concat([lateBlock, Buffer.alloc(800 * 4 * 2 - BLOCK_SIZE)]);
  const console_ = record(8, Buffer.from('login: '));

  const row = (d: Uint8Array) => `${createHash('sha256').update(d).digest('hex')}\tchunk-0000.bin.gz\t2026-12-22\towner\topening view`;
  const approve = (d: Uint8Array): Approved =>
    parseApproved(`sha256\tname\tdecision_date\tdecided_by\treason\n${row(d)}\n`);
  const chunk = async (records: Uint8Array[], approved = true, name = 'chunk-0000.bin.gz') => {
    const data = gzipSync(Buffer.concat(records), { level: 1 });
    writeFileSync(join(dir, 'site', name), data);
    return report(await scanDirectory(join(dir, 'site'), hashes, undefined, approved ? approve(data) : undefined));
  };
  const manifest = (chunks: string[], framebuffer: string) => JSON.stringify({
    format: 'ad5m-trace', version: 1, durationNs: '0', framebuffer, mmioRegions: [], deposition: null,
    chunks: chunks.map((file) => ({ file, startNs: '0', endNs: '0', byteLength: 0, keyframe: true, depositionsBefore: 0 })),
  });
  const fails = (found: string[]) => found.filter((f) => f.startsWith('fail'));

  test('a start screen in a screen record passes with a notice', async () => {
    expect(await chunk([console_, startScreen])).toEqual([
      'notice start-screen chunk-0000.bin.gz#gzip@0:screen:framebuffer approved 2026-12-22, owner, 375 blocks, first at offset 0',
    ]);
  });

  test('a firmwareExe block in a screen record fails, in either channel order', async () => {
    for (const pixels of [planted, swap(planted)]) {
      const found = fails(await chunk([startScreen, rect(800, 2, pixels)]));
      expect(found).toHaveLength(1);
      expect(found[0]).toMatch(/^fail block-4k .*:screen/);
    }
  });

  test('a firmwareExe block split over two screen records fails', async () => {
    const parts = [rect(400, 1, lateBlock.subarray(0, 1600)), rect(8, 78, lateBlock.subarray(1600))];
    expect(fails(await chunk(parts))).toHaveLength(1);
  });

  test('a firmwareExe block or a start screen in a console record fails', async () => {
    for (const bytes of [lateBlock, screen.subarray(0, BLOCK_SIZE)]) {
      expect(fails(await chunk([startScreen, record(8, bytes)])).join()).toContain('block-4k chunk-0000.bin.gz#gzip@0:console');
      const split = [record(8, bytes.subarray(0, 999)), startScreen, record(8, bytes.subarray(999))];
      expect(fails(await chunk(split))).toHaveLength(1);
    }
  });

  test('a secret in a console record of an approved chunk fails', async () => {
    const found = fails(await chunk([startScreen, record(8, Buffer.from('ssid="home net"'))]));
    expect(found.join()).toContain('secret-string');
  });

  test('a start screen as its own file fails, also next to an approved chunk', async () => {
    writeFileSync(join(dir, 'site', 'start.img'), screen);
    const found = fails(await chunk([startScreen]));
    expect(found.some((f) => f.startsWith('fail block-4k start.img'))).toBe(true);
    expect(found.every((f) => f.includes(' start.img '))).toBe(true);
  });

  test('a chunk with screen records that is not listed fails, even without a match', async () => {
    expect(fails(await chunk([startScreen], false)).map((f) => f.split(' ')[1])).toEqual(['recording', 'block-4k']);
    expect(await chunk([rect(1, 1, Buffer.alloc(4))], false)).toEqual([
      'fail recording chunk-0000.bin.gz 1 screen records, not in approved-recordings.tsv',
    ]);
    expect(await chunk([console_], false)).toEqual([]);
  });

  test('a listed file that is no well-formed chunk gets no exception', async () => {
    const bad = [
      [startScreen, Buffer.from([8])],
      [startScreen, record(9, Buffer.alloc(4))],
      [startScreen, record(8, Buffer.alloc(4), 1)],
      [startScreen, record(5, Buffer.alloc(12))],
      [record(5, Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0x20, 3, 0xe0, 1]), swap(screen.subarray(0, FRAME))]))],
      [startScreen, record(1, Buffer.alloc(255))],
      [startScreen, record(3, Buffer.from([2, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]))],
      [record(8, Buffer.alloc(3)), screen.subarray(0, FRAME)],
    ];
    for (const records of bad) {
      const frame = [...records, record(8, screen.subarray(0, BLOCK_SIZE))];
      const found = fails(await chunk(frame)).join();
      expect(found).toContain('block-4k');
      expect(found).toContain('fail recording chunk-0000.bin.gz unreadable recording');
    }
  });

  test('a file that claims to be a chunk must be readable as one', async () => {
    const unreadable = 'fail recording chunk-0000.bin.gz unreadable recording: not a well-formed trace chunk';
    const site = join(dir, 'site');
    for (const data of [Buffer.from('no gzip'), gzipSync(''), Buffer.concat([gzipSync(console_), Buffer.from([0])])]) {
      writeFileSync(join(site, 'chunk-0000.bin.gz'), data);
      expect(report(await scanDirectory(site, hashes))).toContain(unreadable);
    }
    rmSync(join(site, 'chunk-0000.bin.gz'));
    writeFileSync(join(site, 'other.gz'), gzipSync('no record'));
    expect(report(await scanDirectory(site, hashes))).toEqual([]);
    writeFileSync(join(site, 'manifest.json'), manifest(['other.gz'], 'omitted'));
    expect(report(await scanDirectory(site, hashes))).toEqual([unreadable.replace('chunk-0000.bin.gz', 'other.gz')]);
  });

  test('a manifest must be readable, and its chunks and screen must exist', async () => {
    const site = join(dir, 'site');
    writeFileSync(join(site, 'chunk-0000.bin.gz'), gzipSync(console_));
    const check = async (text: string) => {
      writeFileSync(join(site, 'manifest.json'), text);
      return report(await scanDirectory(site, hashes));
    };
    expect(await check(manifest(['chunk-0000.bin.gz'], 'omitted'))).toEqual([]);
    expect(await check('{"name":"a web app"}')).toEqual([]);
    expect((await check(manifest(['chunk-0000.bin.gz'], 'recorded'))).join()).toContain('no screen record was found');
    expect((await check(manifest(['chunk-0000.bin.gz', 'gone.gz'], 'omitted'))).join()).toContain('gone.gz is missing');
    expect((await check(manifest(['../chunk-0000.bin.gz'], 'omitted'))).join()).toContain('unreadable recording');
    expect((await check('{"format":"ad5m-trace"')).join()).toContain('unreadable recording');
  });

  test('a deposition file must equal the records of its chunks', async () => {
    const site = join(dir, 'site');
    const dep = (seed: string) => {
      const d = Buffer.alloc(4 + 64);
      d.writeUInt32LE(2);
      noise(64, seed).copy(d, 4);
      return record(2, d);
    };
    const chunks = [dep('a'), Buffer.concat([dep('b'), dep('c')])];
    chunks.forEach((c, i) => writeFileSync(join(site, `chunk-000${i}.bin.gz`), gzipSync(c)));
    const text = manifest(['chunk-0000.bin.gz', 'chunk-0001.bin.gz'], 'omitted');
    const check = async (data: Uint8Array, count: number) => {
      writeFileSync(join(site, 'deposition.bin.gz'), data);
      writeFileSync(join(site, 'manifest.json'), JSON.stringify({ ...JSON.parse(text), deposition: { file: 'deposition.bin.gz', count, byteLength: 0 } }));
      return report(await scanDirectory(site, hashes)).join();
    };
    const planes = encodeDepositions(depositionRecords(chunks));
    expect(await check(gzipSync(planes), 6)).toBe('');
    expect(await check(gzipSync(planes.map((b, i) => (i === 50 ? b ^ 1 : b))), 6)).toContain('does not equal the deposition records');
    expect(await check(gzipSync(planes), 5)).toContain('holds 6 records, not 5');
    expect(await check(Buffer.from('text'), 6)).toContain('unreadable recording');
    rmSync(join(site, 'manifest.json'));
    expect(report(await scanDirectory(site, hashes)).join()).toContain('does not equal the deposition records');
  });

  test('a recording written by the recorder is recognised', async () => {
    const site = join(dir, 'site');
    const state = (ms: number) => {
      const d = new Uint8Array(AD5M_TWIN_STATE_SIZE + 4);
      new DataView(d.buffer).setBigUint64(Ad5mTwinStateLayout.vtime_ns, BigInt(ms) * 1_000_000n, true);
      return encodeFrame(FrameType.SNAPSHOT, d);
    };
    const picture = (offset: number) => {
      const d = Buffer.alloc(12 + FRAME);
      d.writeUInt16LE(800, 8);
      d.writeUInt16LE(480, 10);
      d.set(swap(screen.subarray(offset, offset + FRAME)), 12);
      return encodeFrame(FrameType.FB_DIRTY, d);
    };
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: (req, s) => (s.upgrade(req) ? undefined : new Response(null, { status: 400 })),
      websocket: {
        open(ws) {
          const text = encodeFrame(FrameType.CONSOLE_OUT, Buffer.from('login: '));
          for (const f of [picture(0), state(0), text, state(500), picture(FRAME), state(1500), state(1600)]) ws.send(f);
          ws.close();
        },
        message() {},
      },
    });
    try {
      const recorder = Bun.spawn(['bun', join(import.meta.dir, '../bridge/record.ts'), '--url', `ws://127.0.0.1:${server.port}`,
        '--out', site, '--chunk-s', '1'], { timeout: 60_000, stdout: 'ignore', stderr: 'inherit' });
      expect(await recorder.exited).toBe(0);
    } finally {
      await server.stop(true);
    }
    const names = ['chunk-0000.bin.gz', 'chunk-0001.bin.gz'];
    const kinds = async (approved?: Approved) =>
      (await scanDirectory(site, hashes, undefined, approved)).map((f) => `${f.severity} ${f.kind} ${f.path.split('/').pop()!.split('#')[0]}`);
    expect(await kinds()).toEqual(names.flatMap((n) => [`fail recording ${n}`, `fail block-4k ${n}`]));
    const rows = names.map((n) => row(readFileSync(join(site, n))));
    const listed = parseApproved(`sha256\tname\tdecision_date\tdecided_by\treason\n${rows.join('\n')}\n`);
    expect(await kinds(listed)).toEqual(names.map((n) => `notice start-screen ${n}`));
  }, 90_000);

  test('only full-size stock pictures count as start screens', () => {
    const image = screen;
    expect(isScreenFile('ota/start.img', image)).toBe(true);
    expect(isScreenFile('ota/mcu.img', image)).toBe(false);
    expect(isScreenFile('ota/boot.img', image.subarray(1))).toBe(false);
    expect(isScreenFile('ota/bootlogo.bmp', image)).toBe(false);
  });

  test('an approval without a date or a decision owner is rejected', () => {
    const good = `sha256\tname\tdecision_date\tdecided_by\treason\n${row(screen)}\n`;
    expect(parseApproved(good).size).toBe(1);
    expect(() => parseApproved(good.replace('2026-12-22', ''))).toThrow('incomplete');
    expect(() => parseApproved(good.replace('\towner', '\t'))).toThrow('incomplete');
    expect(parseApproved(readFileSync(join(import.meta.dir, 'approved-recordings.tsv'), 'utf8'))).toBeInstanceOf(Map);
  });
});
