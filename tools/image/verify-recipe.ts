#!/usr/bin/env bun
// Rebuilds a disk from recipe.json, base.pack and the OTA, and compares it with
// the image. Zero extents are checked too. Exits 1 on any difference.
// SPDX-License-Identifier: GPL-2.0-or-later

import { closeSync, openSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { DiskRecipe } from '../../web/src/disk/resolver.ts';
import { inspect } from './add-ons.ts';
import { options, run } from './args.ts';
import { byText, dataRanges, mapPartition, pread, readGpt } from './fsmap.ts';

const BLOCK = 4096;
const STEP = 1024 * 1024;

type Source = 'zero' | 'base' | 'ota';
type Counts = Record<Source, number>;
/** In bytes of the disk. */
export interface Extent { start: number; length: number; src: Source; off: number }

const sha256 = (data: Uint8Array): string => new Bun.CryptoHasher('sha256').update(data).digest('hex');

export function loadRecipe(dir: string): { recipe: DiskRecipe; extents: Extent[] } {
  const recipe = JSON.parse(readFileSync(join(dir, 'recipe.json'), 'utf8')) as DiskRecipe;
  if (recipe.version !== 2) throw new Error(`Unsupported recipe version ${String(recipe.version)}`);
  const sector = recipe.sector_size;
  return { recipe, extents: recipe.extents.map((e) => ({ start: e.start * sector, length: e.count * sector, src: e.src, off: e.off })) };
}

/** Reads the unpacked base data; every chunk is checked. */
function baseReader(pack: number, base: DiskRecipe['base']): (off: number, length: number) => Buffer {
  let cached = { number: -1, raw: Buffer.alloc(0) as Buffer };
  return (from, length) => {
    const parts: Buffer[] = [];
    for (let off = from; off < from + length; ) {
      const number = Math.floor(off / base.chunk_bytes);
      if (cached.number !== number) {
        const meta = base.chunks[number];
        if (!meta) throw new Error(`base offset ${off} is outside the pack`);
        const comp = pread(pack, meta.off, meta.comp_len);
        const raw = gunzipSync(comp);
        if (sha256(comp) !== meta.comp_sha256 || sha256(raw) !== meta.raw_sha256 || raw.length !== meta.raw_len) throw new Error(`base.pack chunk ${number} does not match its metadata`);
        cached = { number, raw };
      }
      const inner = off % base.chunk_bytes;
      const part = cached.raw.subarray(inner, inner + from + length - off);
      if (!part.length) throw new Error(`base offset ${off} is outside the pack`);
      parts.push(part);
      off += part.length;
    }
    return Buffer.concat(parts);
  };
}

/** For files whose name is one of `names`: their 4 KiB blocks on the disk by source. A block with any base sector counts as base, else with any OTA sector as ota. */
export function fileSources(disk: string, extents: readonly Extent[], names: readonly string[]): { path: string; blocks: number; counts: Counts }[] {
  const at = (byte: number): number => {
    let [lo, hi] = [0, extents.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (extents[mid]!.start <= byte) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  };
  const fd = openSync(disk, 'r');
  try {
    return readGpt(fd, statSync(disk).size).flatMap((part) =>
      (mapPartition(fd, part.start, part.end)?.files ?? []).filter((item) => item.paths.some((p) => names.includes(p.split('/').at(-1)!))).map((item) => {
        const counts: Counts = { zero: 0, base: 0, ota: 0 };
        for (const { fileOff, diskOff, length } of item.runs) {
          for (let pos = 0; pos < Math.min(length, item.size - fileOff); pos += BLOCK) {
            const hi = diskOff + Math.min(pos + BLOCK, length);
            const found = new Set<Source>();
            for (let i = at(diskOff + pos); i < extents.length && extents[i]!.start < hi; i++) found.add(extents[i]!.src);
            counts[found.has('base') ? 'base' : found.has('ota') ? 'ota' : 'zero']++;
          }
        }
        const blocks = Math.ceil(item.size / BLOCK);
        counts.zero = blocks - counts.ota - counts.base; // file holes included
        return { path: `${part.name}:/${item.paths[0]}`, blocks, counts };
      })).sort((a, b) => byText(a.path, b.path));
  } finally {
    closeSync(fd);
  }
}

export interface Verdict {
  /** Sectors per source. */
  sectors: Counts;
  /** Differing sectors per source. */
  bad: Counts;
  /** The first of them. */
  samples: string[];
}

export function verify(disk: string, recipeDir: string, otaPath: string): Verdict {
  const { recipe, extents } = loadRecipe(recipeDir);
  const sector = recipe.sector_size;
  if (recipe.disk_size !== statSync(disk).size || recipe.ota.size !== statSync(otaPath).size) throw new Error('Disk or OTA size differs from the recipe');
  const ota = readFileSync(otaPath);
  if (sha256(ota) !== recipe.ota.sha256) throw new Error('OTA SHA-256 differs from the recipe');
  const fd = openSync(disk, 'r');
  const pack = openSync(join(recipeDir, 'base.pack'), 'r');
  try {
    const { lacks, readsSticks, seed } = inspect(fd, recipe.disk_size);
    if ((recipe.add_ons ?? false) !== !lacks.length) throw new Error(`add_ons differs from the disk, which lacks: ${lacks.join(', ') || 'nothing'}`);
    if ((recipe.forge_x_usb ?? false) !== readsSticks) throw new Error(`forge_x_usb differs from the disk, which says ${readsSticks}`);
    if ((recipe.seed ?? null) !== seed) throw new Error(`seed differs from the disk, which says ${seed}`);
    const sectors: Counts = { zero: 0, base: 0, ota: 0 };
    let end = 0;
    for (const ext of extents) {
      if (ext.start !== end || ext.length <= 0) throw new Error(`Extents leave a gap or overlap at byte ${end}`);
      if (!(ext.src in sectors)) throw new Error(`Unknown source ${ext.src}`);
      end += ext.length;
      sectors[ext.src] += ext.length / sector;
    }
    if (end !== recipe.disk_size) throw new Error(`Extents end at ${end}, disk at ${recipe.disk_size}`);

    const bad: Counts = { zero: 0, base: 0, ota: 0 };
    const samples: string[] = [];
    const readBase = baseReader(pack, recipe.base);
    for (const ext of extents) {
      const stop = ext.start + ext.length;
      // Holes read as zero, so a zero extent needs only its data ranges.
      for (const [lo, hi] of ext.src === 'zero' ? dataRanges(fd, ext.start, stop) : [[ext.start, stop] as const]) {
        for (let pos = lo; pos < hi; pos += STEP) {
          const want = pread(fd, pos, Math.min(STEP, hi - pos));
          const off = ext.off + pos - ext.start;
          const got = ext.src === 'zero' ? Buffer.alloc(want.length) : ext.src === 'ota' ? ota.subarray(off, off + want.length) : readBase(off, want.length);
          if (got.equals(want)) continue;
          for (let i = 0; i < want.length; i += sector) {
            if (got.subarray(i, i + sector).equals(want.subarray(i, i + sector))) continue;
            bad[ext.src]++;
            if (samples.length < 5) samples.push(`sector ${Math.floor((pos + i) / sector)} (${ext.src})`);
          }
        }
      }
    }
    return { sectors, bad, samples };
  } finally {
    closeSync(pack);
    closeSync(fd);
  }
}

const USAGE = `Usage: bun tools/image/verify-recipe.ts --disk IMG --recipe-dir DIR --ota FILE [--file NAME]...

  --file NAME   also show where the blocks of files with this name come from`;

function main(args: string[]): number {
  const o = options(args, {
    disk: { type: 'string' }, 'recipe-dir': { type: 'string' }, ota: { type: 'string' }, file: { type: 'string', multiple: true, default: [] },
  }, ['disk', 'recipe-dir', 'ota']);
  const { sectors, bad, samples } = verify(o.disk!, o['recipe-dir']!, o.ota!);
  // One decimal, a tie rounded to the even digit.
  const eighths = (n: number): string => `${Math.floor(n / 8)}.${'01245689'[n % 8]}`;
  const row = (...cells: (string | number)[]): string => cells.map((c, i) => (i ? String(c).padStart(i === 2 ? 16 : 12) : String(c).padEnd(8))).join('');
  console.log(row('source', 'sectors', '4 KiB blocks', 'mismatched'));
  for (const src of ['ota', 'base', 'zero'] as const) console.log(row(src, sectors[src], eighths(sectors[src]), bad[src]));
  if (o.file.length) {
    const line = (...cells: (string | number)[]): string => cells.map((c, i) => String(c).padStart(i ? 7 : 11)).join('');
    console.log(`${line('file blocks', 'ota', 'base', 'zero')}  path`);
    for (const { path, blocks, counts } of fileSources(o.disk!, loadRecipe(o['recipe-dir']!).extents, o.file)) console.log(`${line(blocks, counts.ota, counts.base, counts.zero)}  ${path}`);
  }
  for (const sample of samples) console.error(`mismatch at ${sample}`);
  return Object.values(bad).some(Boolean) ? 1 : 0;
}

if (import.meta.main) await run(USAGE, main);
