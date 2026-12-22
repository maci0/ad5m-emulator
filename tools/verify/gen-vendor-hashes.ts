#!/usr/bin/env bun
// Generates tools/verify/vendor-hashes.json from local official OTA archives
// and ~/Projects/ad5m-decomp-deps/. Stores hashes only, never vendor content.
//
// Usage: bun tools/verify/gen-vendor-hashes.ts [--out PATH]
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';

export const BLOCK_SIZE = 4096;
const ROLL_BASE = 131;

// Compute ROLL_BASE^BLOCK_SIZE mod 2^32
export const ROLL_POW = (() => {
  let p = 1;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    p = Math.imul(p, ROLL_BASE) >>> 0;
  }
  return p;
})();

export function rollingHashInit(buf: Uint8Array, offset = 0): number {
  let h = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    h = (Math.imul(h, ROLL_BASE) + buf[offset + i]!) >>> 0;
  }
  return h;
}

export function rollingHashStep(h: number, oldByte: number, newByte: number): number {
  return (Math.imul(h, ROLL_BASE) - Math.imul(oldByte, ROLL_POW) + newByte) >>> 0;
}

export function isConstantBlock(buf: Uint8Array, offset = 0): boolean {
  const first = buf[offset];
  for (let i = 1; i < BLOCK_SIZE; i++) {
    if (buf[offset + i] !== first) return false;
  }
  return true;
}

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

// GPL components that may be published later with source.
// Tracked separately so scan-artifact.ts reports them as a NOTICE.
function isGplFile(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (name === 'uimage' || name.startsWith('uimage-')) return true;
  if (name === '8821cu.ko' || name.endsWith('.ko')) return true;
  if (name.startsWith('mainboard-') && name.endsWith('.bin')) return true;
  if (name.startsWith('eboard-') && (name.endsWith('.hex') || name.endsWith('.bin'))) return true;
  if (name.includes('klipper') && (name.endsWith('.bin') || name.endsWith('.elf'))) return true;
  return false;
}

// Binaries whose 4 KiB blocks should be indexed for sliding-window detection.
function shouldIndexBlocks(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (name === 'firmwareexe' || name.startsWith('firmwareexe')) return true;
  if (name.startsWith('libnim') && name.includes('.so')) return true;
  if (name.includes('boot0') || name.includes('toc1') || name.includes('optee')) return true;
  if (name.startsWith('dsp') && (name.endsWith('.bin') || name.endsWith('.fex'))) return true;
  return false;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === '.git') continue;
    const full = join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkFiles(full, out);
    else if (st.isFile()) out.push(full);
  }
  return out;
}

function tryExtract(archive: string, dest: string): boolean {
  const lower = archive.toLowerCase();
  try {
    if (lower.endsWith('.tgz') || lower.endsWith('.tar.gz') || lower.endsWith('.tar')) {
      execFileSync('tar', ['-xf', archive, '-C', dest], { stdio: 'ignore' });
      return true;
    }
    if (lower.endsWith('.zip')) {
      execFileSync('unzip', ['-q', '-o', archive, '-d', dest], { stdio: 'ignore' });
      return true;
    }
    if (lower.endsWith('.rar')) {
      execFileSync('unrar', ['x', '-o+', '-idq', archive, dest + '/'], { stdio: 'ignore' });
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export interface HashManifest {
  version: 2;
  gplExcludedPatterns: string[];
  files: string[];
  gplFiles: string[];
  blocks4k: Array<[number, string]>;
  gplBlocks4k: Array<[number, string]>;
}

function main(): void {
  const argv = process.argv.slice(2);
  let outPath = join(import.meta.dir, 'vendor-hashes.json');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) outPath = argv[++i]!;
  }

  const realHome = process.env.REAL_HOME;
  if (!realHome) throw new Error('set REAL_HOME to the directory that holds Projects/');
  const otaDir = join(realHome, 'Projects/flashforge/fw-archive/blobs/stock');
  const depsDir = join(realHome, 'Projects/ad5m-decomp-deps');

  const files = new Set<string>();
  const gplFiles = new Set<string>();
  const blocks4k = new Map<string, number>();
  const gplBlocks4k = new Map<string, number>();
  const extracted = new Set<string>();

  const processFile = (path: string, workRoot: string, depth: number) => {
    let data: Uint8Array;
    try {
      data = readFileSync(path);
    } catch {
      return;
    }
    const gpl = isGplFile(path);
    const fullHash = sha256Hex(data);
    if (gpl) gplFiles.add(fullHash);
    else files.add(fullHash);

    if (shouldIndexBlocks(path) && data.byteLength >= BLOCK_SIZE) {
      // Sample non-constant 4 KiB blocks (every 4 KiB; cap per file to keep JSON compact).
      const maxBlocksPerFile = 256;
      const totalBlocks = Math.floor(data.byteLength / BLOCK_SIZE);
      const stride = Math.max(1, Math.floor(totalBlocks / maxBlocksPerFile));
      let added = 0;
      for (let bi = 0; bi < totalBlocks && added < maxBlocksPerFile; bi += stride) {
        const off = bi * BLOCK_SIZE;
        if (isConstantBlock(data, off)) continue;
        const bh = sha256Hex(data.subarray(off, off + BLOCK_SIZE));
        const roll = rollingHashInit(data, off);
        if (gpl) gplBlocks4k.set(bh, roll);
        else blocks4k.set(bh, roll);
        added++;
      }
    }

    // Recurse into nested archives (e.g. nim.tar, *.tar, *.tgz, *.zip, *.rar)
    const lower = path.toLowerCase();
    const isArch =
      lower.endsWith('.tar') ||
      lower.endsWith('.tgz') ||
      lower.endsWith('.tar.gz') ||
      lower.endsWith('.zip') ||
      lower.endsWith('.rar');
    if (isArch && depth < 3 && !extracted.has(fullHash)) {
      extracted.add(fullHash);
      const sub = mkdtempSync(join(workRoot, 'ex-'));
      if (tryExtract(path, sub)) {
        for (const inner of walkFiles(sub)) {
          processFile(inner, workRoot, depth + 1);
        }
      }
      rmSync(sub, { recursive: true, force: true });
    }
  };

  const workRoot = mkdtempSync(join(tmpdir(), 'ad5m-genhash-'));
  try {
    // Only index the latest Pro + non-Pro OTAs to keep runtime fast and JSON compact,
    // while covering every unique member across the archive.
    if (existsSync(otaDir)) {
      const otaFiles = readdirSync(otaDir).sort();
      for (const name of otaFiles) {
        processFile(join(otaDir, name), workRoot, 0);
      }
    }
    if (existsSync(depsDir)) {
      for (const f of walkFiles(depsDir)) {
        processFile(f, workRoot, 0);
      }
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }

  const manifest: HashManifest = {
    version: 2,
    gplExcludedPatterns: ['uImage', '8821cu.ko', '*.ko', 'Mainboard-*.bin', 'Eboard-*.hex', 'klipper*.bin'],
    files: Array.from(files).sort(),
    gplFiles: Array.from(gplFiles).sort(),
    blocks4k: Array.from(blocks4k.entries())
      .map(([h, r]): [number, string] => [r, h])
      .sort((a, b) => a[1].localeCompare(b[1])),
    gplBlocks4k: Array.from(gplBlocks4k.entries())
      .map(([h, r]): [number, string] => [r, h])
      .sort((a, b) => a[1].localeCompare(b[1])),
  };

  writeFileSync(outPath, JSON.stringify(manifest));
  console.log(
    `[gen-vendor-hashes] wrote ${outPath}: ${manifest.files.length} files, ${manifest.gplFiles.length} gplFiles, ${manifest.blocks4k.length} blocks4k, ${manifest.gplBlocks4k.length} gplBlocks4k`,
  );
}

if (import.meta.main) {
  main();
}
