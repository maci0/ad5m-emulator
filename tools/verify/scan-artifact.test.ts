// Unit tests for scan-artifact.ts: planted file, planted block at odd offset,
// planted block inside a gzip chunk, secret string, and fail-closed empty list.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, test } from 'bun:test';
import { BLOCK_SIZE, rollingHashInit, type HashManifest } from './gen-vendor-hashes.ts';
import { scanDirectory } from './scan-artifact.ts';

function makeBlock(seed: number): { buf: Uint8Array; roll: number; sha: string } {
  const buf = new Uint8Array(BLOCK_SIZE);
  for (let i = 0; i < BLOCK_SIZE; i++) buf[i] = (i * seed + 17) & 0xff;
  return {
    buf,
    roll: rollingHashInit(buf, 0),
    sha: createHash('sha256').update(buf).digest('hex'),
  };
}

describe('scan-artifact', () => {
  test('fails closed (exit 2) on empty hash list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad5m-scan-empty-'));
    try {
      const emptyList = join(dir, 'empty.json');
      writeFileSync(emptyList, JSON.stringify({ version: 2, files: [], blocks4k: [] }));
      let status = 0;
      try {
        execFileSync('bun', ['tools/verify/scan-artifact.ts', dir, '--hashes', emptyList], {
          stdio: 'pipe',
        });
      } catch (e) {
        status = (e as { status?: number }).status ?? 1;
      }
      expect(status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('catches planted file, odd-offset block, gzip block, and secret string', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ad5m-scan-dirty-'));
    try {
      const fileContent = new TextEncoder().encode('fake-vendor-file-contents');
      const fileSha = createHash('sha256').update(fileContent).digest('hex');
      writeFileSync(join(dir, 'vendor.bin'), fileContent);

      const blk = makeBlock(37);
      const oddBuf = new Uint8Array(123 + BLOCK_SIZE + 55);
      oddBuf.set(blk.buf, 123);
      writeFileSync(join(dir, 'shifted.bin'), oddBuf);

      const gzBlk = makeBlock(73);
      writeFileSync(join(dir, 'chunk.bin.gz'), gzipSync(gzBlk.buf));

      writeFileSync(join(dir, 'leak.txt'), '-----BEGIN PRIVATE KEY-----\nabc\n');

      const manifest: HashManifest = {
        version: 2,
        gplExcludedPatterns: [],
        files: [fileSha],
        gplFiles: [],
        blocks4k: [
          [blk.roll, blk.sha],
          [gzBlk.roll, gzBlk.sha],
        ],
        gplBlocks4k: [],
      };

      const findings = scanDirectory(dir, manifest);
      expect(findings.some((f) => f.kind === 'file-sha256' && f.severity === 'fail')).toBe(true);
      expect(findings.some((f) => f.path.endsWith('shifted.bin') && f.kind === 'block-4k' && f.detail.includes('offset=123'))).toBe(true);
      expect(findings.some((f) => f.path.includes('chunk.bin.gz#decompressed') && f.kind === 'block-4k')).toBe(true);
      expect(findings.some((f) => f.kind === 'secret-string' && f.severity === 'fail')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
