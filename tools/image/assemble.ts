#!/usr/bin/env bun
// Writes the disk that the page would show to the machine, read with the
// page's own code (web/src/disk): the base pack by range requests from a local
// server, the package from a file, every chunk checked.
//
//   assemble.ts RECIPE_DIR OTA OUT.img
//
// OUT.img is sparse and holds vendor bytes, so keep it in .scratch or build.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { type FileHandle, open } from 'node:fs/promises';
import { join } from 'node:path';
import { openPickedDisk } from '../../web/src/disk/recipe-disk.ts';
import type { DiskRecipe } from '../../web/src/disk/resolver.ts';

const STEP = 1024 * 1024;

/** The pieces of the disk that hold data, in order. */
function* pieces(recipe: DiskRecipe): Generator<{ at: number; length: number }> {
  for (const e of recipe.extents) {
    if (e.src === 'zero') continue;
    const end = (e.start + e.count) * recipe.sector_size;
    for (let at = e.start * recipe.sector_size; at < end; at += STEP) yield { at, length: Math.min(STEP, end - at) };
  }
}

/** Gives the empty `file` at `path` its size. NTFS keeps the empty parts only in a file that is marked; without the mark the disk is right, but takes its full size. */
export async function sizeSparse(file: FileHandle, path: string, size: number): Promise<void> {
  if (process.platform === 'win32') Bun.spawnSync(['fsutil', 'sparse', 'setflag', path], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  await file.truncate(size);
}

/** Bytes that a sparse disk takes. */
export function dataBytes(recipe: DiskRecipe): number {
  let sum = 0;
  for (const { length } of pieces(recipe)) sum += length;
  return sum;
}

/** SHA-256 of the data on a disk that assembleDisk wrote; its empty parts are not read. */
export async function hashDisk(recipe: DiskRecipe, path: string): Promise<string> {
  const hash = createHash('sha256');
  const file = await open(path, 'r');
  try {
    const buffer = new Uint8Array(STEP);
    for (const { at, length } of pieces(recipe)) {
      const { bytesRead } = await file.read(buffer, 0, length, at);
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
  return hash.digest('hex');
}

/** Writes the disk to `out`, which must not exist. `sha256` is what hashDisk gives for it. */
export async function assembleDisk(recipe: DiskRecipe, pack: Blob, ota: Blob, out: string): Promise<{ size: number; written: number; sha256: string }> {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
      if (!range) return new Response(null, { status: 400 });
      return new Response(pack.slice(Number(range[1]), Number(range[2]) + 1), { status: 206 });
    },
  });
  try {
    const file = await open(out, 'wx');
    try {
      const disk = await openPickedDisk({ kind: 'recipe', recipe, packUrl: server.url.href, ota });
      const hash = createHash('sha256');
      let written = 0;
      await sizeSparse(file, out, disk.size);
      for (const { at, length } of pieces(recipe)) {
        const data = await disk.read(at, length);
        await file.write(data, 0, data.length, at);
        hash.update(data);
        written += data.length;
      }
      await file.sync();
      return { size: disk.size, written, sha256: hash.digest('hex') };
    } finally {
      await file.close();
    }
  } finally {
    await server.stop(true);
  }
}

if (import.meta.main) {
  const [dir, ota, out] = process.argv.slice(2);
  if (!dir || !ota || !out) {
    console.error('usage: assemble.ts RECIPE_DIR OTA OUT.img');
    process.exit(2);
  }
  const recipe = await Bun.file(join(dir, 'recipe.json')).json() as DiskRecipe;
  const { size, written } = await assembleDisk(recipe, Bun.file(join(dir, 'base.pack')), Bun.file(ota), out);
  console.log(`${out}: ${size} bytes, ${written} written`);
}
