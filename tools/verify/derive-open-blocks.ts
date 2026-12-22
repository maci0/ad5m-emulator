#!/usr/bin/env bun
// Writes open-blocks.tsv: 4 KiB blocks of upstream open-source releases that
// vendor files contain as well. The bytes come from the release archive alone.
// Only then are they looked up in the vendor list, so that the file holds the
// few blocks that matter. A hash reported by a scan is never an input.
//
// Usage: bun tools/verify/derive-open-blocks.ts [--check]
// Archives are cached in $AD5M_UPSTREAM_DIR, by default
// ~/.cache/ad5m-emulator/upstream. Needs tar, clang and llvm-objcopy.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { encodeOpenList, HashIndex, type OpenEntry } from './hash-list.ts';

interface Component extends Omit<OpenEntry, 'block'> {
  /** Returns bytes made from the unpacked archive. */
  derive(source: string, work: string): Uint8Array[];
}

export const COMPONENTS: Component[] = [
  {
    component: 'zlib',
    version: '1.3.1',
    licence: 'Zlib',
    source: 'https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz',
    archiveSha256: '9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23',
    derivation: '.rodata of crc32.c compiled by clang for armv7a',
    derive(source, work) {
      const object = join(work, 'crc32.o');
      const flags = ['--target=armv7a-linux-gnueabi', '-O2', '-ffreestanding', '-DZ_SOLO', '-DZ_U4=unsigned'];
      execFileSync('clang', [...flags, '-c', join(source, 'zlib-1.3.1/crc32.c'), '-o', object], { timeout: 60_000 });
      const tables = join(work, 'crc32.rodata');
      execFileSync('llvm-objcopy', ['-O', 'binary', '--only-section=.rodata', object, tables], { timeout: 60_000 });
      return [readFileSync(tables)];
    },
  },
];

function cachePath(c: Component): string {
  const dir = process.env.AD5M_UPSTREAM_DIR ?? join(homedir(), '.cache/ad5m-emulator/upstream');
  mkdirSync(dir, { recursive: true });
  return join(dir, basename(new URL(c.source).pathname));
}

/** True if deriving needs no network. */
export function isCached(): boolean {
  return COMPONENTS.every((c) => existsSync(cachePath(c)));
}

async function archive(c: Component): Promise<string> {
  const path = cachePath(c);
  if (!existsSync(path)) {
    const response = await fetch(c.source, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`${c.source}: HTTP ${response.status}`);
    writeFileSync(`${path}.part`, new Uint8Array(await response.arrayBuffer()));
    renameSync(`${path}.part`, path);
  }
  const sha = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (sha !== c.archiveSha256) throw new Error(`${path}: SHA-256 is ${sha}, expected ${c.archiveSha256}`);
  return path;
}

export async function deriveOpenList(vendor: HashIndex): Promise<string> {
  const entries = new Map<string, OpenEntry>();
  for (const c of COMPONENTS) {
    const work = mkdtempSync(join(tmpdir(), 'ad5m-derive-'));
    try {
      execFileSync('tar', ['-xf', await archive(c), '-C', work], { timeout: 60_000 });
      const { derive, ...evidence } = c;
      for (const bytes of derive(work, work)) {
        vendor.scan(bytes, ({ sha }) => {
          if (!entries.has(sha)) entries.set(sha, { block: sha, ...evidence });
        });
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return encodeOpenList([...entries.values()]);
}

if (import.meta.main) {
  const path = join(import.meta.dir, 'open-blocks.tsv');
  const text = await deriveOpenList(new HashIndex(readFileSync(join(import.meta.dir, 'vendor-hashes.bin'))));
  if (process.argv[2] === '--check') {
    if (readFileSync(path, 'utf8') !== text) {
      console.error('[derive-open-blocks] FAIL: open-blocks.tsv differs from what the releases give');
      process.exit(1);
    }
    console.log('[derive-open-blocks] OK: open-blocks.tsv is reproduced from the releases');
  } else {
    writeFileSync(path, text);
    console.log(`[derive-open-blocks] wrote ${text.trimEnd().split('\n').length - 2} entries`);
  }
}
