#!/usr/bin/env bun
// Writes tools/verify/vendor-hashes.bin from official OTA packages and the boot
// chain images. Lists every block of every file, including files in nested
// tars and archives. Fails if an archive cannot be unpacked.
//
// Usage: bun tools/verify/gen-vendor-hashes.ts [--out FILE]
//   AD5M_OTA_FILES  packages to list, separated by ':'
//   AD5M_DEPS_DIR   directory with boot0, TOC1, OP-TEE, DSP and MCU images
//   AD5M_BOOT_AREA  output of tools/bootchain/build.sh with the stock parts
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { BLOCK_SIZE, emptySets, encodeHashList, isFillBlock, rollingHashInit, shortSha, type HashSets } from './hash-list.ts';

// Shorter files and tails are too common to identify anything.
const MIN_CONTENT = 64;

/** Built from GPL source: reported as a notice, since they may be published with it. */
export function isGplFile(path: string): boolean {
  const name = basename(path).toLowerCase();
  return /^uimage(-|$)/.test(name) || name === '8821cu.ko' || /^(mainboard|eboard)-\d+\.(bin|hex|elf)$/.test(name);
}

const SCREEN_IMG_SIZE = 800 * 480 * 4 * 2;
const SCREEN_NAMES = ['boot.img', 'start.img', 'end.img', 'bootlogo.bmp', 'fastbootlogo.bmp'];

/** A stock start screen: two 800x480 BGRA frames, or an 800x480 24-bit bitmap. */
export function isScreenFile(path: string, data: Uint8Array): boolean {
  if (!SCREEN_NAMES.includes(basename(path))) return false;
  if (path.endsWith('.img')) return data.length === SCREEN_IMG_SIZE;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return (
    data.length >= 54 + 800 * 480 * 3 && data[0] === 0x42 && data[1] === 0x4d &&
    v.getInt32(18, true) === 800 && Math.abs(v.getInt32(22, true)) === 480 && v.getUint16(28, true) === 24
  );
}

export function addFile(sets: HashSets, name: string, data: Uint8Array, blocksToo = true): void {
  if (data.length < MIN_CONTENT) return;
  const gpl = isGplFile(name);
  (gpl ? sets.gplFiles : sets.files).add(shortSha(data));
  if (!blocksToo) return;
  const blocks = gpl ? sets.gplBlocks : isScreenFile(name, data) ? sets.screenBlocks : sets.blocks;
  for (let off = 0; data.length - off >= MIN_CONTENT; off += BLOCK_SIZE) {
    let block = data.subarray(off, off + BLOCK_SIZE);
    if (block.length < BLOCK_SIZE) {
      // A filesystem pads the last block with zeros.
      const padded = new Uint8Array(BLOCK_SIZE);
      padded.set(block);
      block = padded;
    }
    if (!isFillBlock(block)) blocks.set(shortSha(block), rollingHashInit(block));
  }
}

function hasBytes(data: Uint8Array, offset: number, bytes: number[]): boolean {
  return bytes.every((b, i) => data[offset + i] === b);
}

/** Unpacks an archive or a compressed file into dest. Returns false for other files. */
function unpack(path: string, data: Uint8Array, dest: string): boolean {
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  if (hasBytes(data, 257, [0x75, 0x73, 0x74, 0x61, 0x72])) {
    run('tar', ['--no-same-permissions', '-xf', path, '-C', dest]);
    return true;
  }
  if (hasBytes(data, 0, [0x50, 0x4b, 3, 4])) {
    run('unzip', ['-q', '-o', path, '-d', dest]);
    return true;
  }
  if (hasBytes(data, 0, [0x52, 0x61, 0x72, 0x21])) {
    run('unrar', ['x', '-o+', '-idq', path, `${dest}/`]);
    return true;
  }
  const filters: [string, number[]][] = [
    ['gzip', [0x1f, 0x8b, 8]],
    ['xz', [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0]],
    ['zstd', [0x28, 0xb5, 0x2f, 0xfd]],
    ['bzip2', [0x42, 0x5a, 0x68]],
  ];
  const filter = filters.find(([, magic]) => hasBytes(data, 0, magic));
  if (!filter) return false;
  const out = openSync(join(dest, basename(path).replace(/\.(gz|xz|zst|bz2)$/i, '')), 'w');
  try {
    execFileSync(filter[0], ['-dc', path], { stdio: ['ignore', out, 'pipe'] });
  } finally {
    closeSync(out);
  }
  return true;
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && !`${e.parentPath}/`.includes('/.git/'))
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

/** Entries of a boot area without vendor content: bootarea.py makes them. */
const OWN_ENTRIES = new Set(['sdmmc_arg']);

/** Lists the parts of a boot area, each as a file of its own. */
export function addBootArea(sets: HashSets, dir: string): string[] {
  const layout = JSON.parse(readFileSync(join(dir, 'layout.json'), 'utf8')) as {
    name: string; file: string; file_offset: number; size: number; sha256: string;
  }[];
  return layout.filter((e) => !OWN_ENTRIES.has(e.name)).map((e) => {
    const data = readFileSync(join(dir, basename(e.file))).subarray(e.file_offset, e.file_offset + e.size);
    if (createHash('sha256').update(data).digest('hex') !== e.sha256) throw new Error(`${dir}: ${e.name} has a wrong SHA-256`);
    addFile(sets, e.name, data);
    return e.name;
  });
}

function requireEnv(name: string, what: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`set ${name} to the ${what}`);
  return value;
}

function main(argv: string[]): void {
  const out = argv[0] === '--out' && argv[1] ? argv[1] : join(import.meta.dir, 'vendor-hashes.bin');
  const packages = requireEnv('AD5M_OTA_FILES', "OTA packages to list, separated by ':'").split(':');
  const deps = requireEnv('AD5M_DEPS_DIR', 'directory with the boot chain, OP-TEE, DSP and MCU images');
  const bootArea = requireEnv('AD5M_BOOT_AREA', 'boot area of tools/bootchain with the stock parts');
  for (const path of [...packages, deps, bootArea]) {
    if (!existsSync(path)) throw new Error(`no such input: ${path}`);
  }

  const sets = emptySets();
  // The control package's splash shares most of its picture with start.img.
  const mcuSplash = emptySets();
  const seen = new Set<string>();
  const work = mkdtempSync(join(tmpdir(), 'ad5m-genhash-'));

  const visit = (path: string): void => {
    const data = readFileSync(path);
    const key = `${isGplFile(path)} ${isScreenFile(path, data)} ${shortSha(data)}`;
    if (seen.has(key)) return;
    seen.add(key);
    const dest = mkdtempSync(join(work, 'x-'));
    // The blocks of a plain archive are those of its members, so only files
    // that do not unpack are listed block by block.
    const unpacked = unpack(path, data, dest);
    const splash = basename(path) === 'mcu.img' && data.length === SCREEN_IMG_SIZE;
    addFile(splash ? mcuSplash : sets, path, data, !unpacked);
    if (unpacked) for (const inner of listFiles(dest)) visit(inner);
    rmSync(dest, { recursive: true, force: true });
  };

  try {
    for (const path of packages) visit(path);
    for (const path of listFiles(deps)) visit(path);
    addBootArea(sets, bootArea);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  // The same bytes can be in a GPL file and in an archive with another name.
  for (const sha of sets.gplFiles) sets.files.delete(sha);
  for (const sha of sets.gplBlocks.keys()) {
    sets.blocks.delete(sha);
    sets.screenBlocks.delete(sha);
  }
  // A block that any other vendor file holds is not a screen block. What only
  // mcu.img holds is not one either.
  for (const sha of sets.blocks.keys()) sets.screenBlocks.delete(sha);
  for (const sha of mcuSplash.files) sets.files.add(sha);
  for (const [sha, roll] of mcuSplash.blocks) {
    if (!sets.screenBlocks.has(sha) && !sets.gplBlocks.has(sha)) sets.blocks.set(sha, roll);
  }

  const encoded = encodeHashList(sets);
  writeFileSync(out, encoded);
  console.log(
    `[gen-vendor-hashes] ${encoded.length} bytes: ${sets.files.size} files, ${sets.gplFiles.size} GPL files, ` +
      `${sets.blocks.size} blocks, ${sets.gplBlocks.size} GPL blocks, ` +
      `${sets.screenBlocks.size} screen blocks`,
  );
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`[gen-vendor-hashes] FAIL: ${(err as Error).message}`);
    process.exit(2);
  }
}
