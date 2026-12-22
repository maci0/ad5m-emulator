#!/usr/bin/env bun
// Scans a built/deployed directory for vendor files, 4 KiB vendor blocks at
// ANY byte offset (via rolling hash filter + SHA-256 confirmation), compressed
// streams (gzip, brotli, zstd), and secret strings (private keys, Wi-Fi creds).
//
// Fails closed: missing, empty, or malformed hash list exits 2.
// GPL components (uImage, 8821cu.ko, Klipper MCU images) are reported as NOTICE.
//
// Usage: bun tools/verify/scan-artifact.ts DIR [--hashes FILE]
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import {
  BLOCK_SIZE,
  isConstantBlock,
  rollingHashInit,
  rollingHashStep,
  type HashManifest,
} from './gen-vendor-hashes.ts';

export { BLOCK_SIZE };

export interface ScanFinding {
  path: string;
  kind: 'file-sha256' | 'block-4k' | 'secret-string';
  severity: 'fail' | 'notice';
  detail: string;
}

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'wpa-psk', re: /psk\s*=\s*"[^"]{8,}"/ },
  { name: 'wifi-ssid', re: /ssid\s*=\s*"[^"]{2,}"/ },
];

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else if (st.isFile()) out.push(full);
  }
  return out;
}

function validateManifest(raw: unknown): HashManifest {
  if (!raw || typeof raw !== 'object') {
    throw new Error('hash list is not an object');
  }
  const m = raw as Partial<HashManifest>;
  if (!Array.isArray(m.files) || !Array.isArray(m.blocks4k)) {
    throw new Error('hash list missing files or blocks4k arrays');
  }
  if (m.files.length === 0 && m.blocks4k.length === 0) {
    throw new Error('hash list is empty (fail closed)');
  }
  return {
    version: 2,
    gplExcludedPatterns: Array.isArray(m.gplExcludedPatterns) ? m.gplExcludedPatterns : [],
    files: m.files,
    gplFiles: Array.isArray(m.gplFiles) ? m.gplFiles : [],
    blocks4k: m.blocks4k,
    gplBlocks4k: Array.isArray(m.gplBlocks4k) ? m.gplBlocks4k : [],
  };
}

function tryDecompress(path: string, data: Uint8Array): Uint8Array | null {
  const lower = path.toLowerCase();
  try {
    if (lower.endsWith('.gz') || (data.byteLength >= 2 && data[0] === 0x1f && data[1] === 0x8b)) {
      return new Uint8Array(gunzipSync(data));
    }
    if (lower.endsWith('.br')) {
      return new Uint8Array(brotliDecompressSync(data));
    }
    if (
      lower.endsWith('.zst') ||
      (data.byteLength >= 4 && data[0] === 0x28 && data[1] === 0xb5 && data[2] === 0x2f && data[3] === 0xfd)
    ) {
      const out = execFileSync('zstd', ['-d', '-c'], { input: data, maxBuffer: 64 * 1024 * 1024 });
      return new Uint8Array(out);
    }
  } catch {
    return null;
  }
  return null;
}

export function scanDirectory(dir: string, hashes: HashManifest): ScanFinding[] {
  const fileSet = new Set(hashes.files.map((h) => h.toLowerCase()));
  const gplFileSet = new Set(hashes.gplFiles.map((h) => h.toLowerCase()));

  const rollMap = new Map<number, Set<string>>();
  for (const [roll, h] of hashes.blocks4k) {
    let s = rollMap.get(roll);
    if (!s) {
      s = new Set();
      rollMap.set(roll, s);
    }
    s.add(h.toLowerCase());
  }

  const gplRollMap = new Map<number, Set<string>>();
  for (const [roll, h] of hashes.gplBlocks4k) {
    let s = gplRollMap.get(roll);
    if (!s) {
      s = new Set();
      gplRollMap.set(roll, s);
    }
    s.add(h.toLowerCase());
  }

  const findings: ScanFinding[] = [];
  const decoder = new TextDecoder('latin1');

  const scanBuffer = (label: string, data: Uint8Array, depth: number) => {
    const fullHash = sha256Hex(data);
    if (fileSet.has(fullHash)) {
      findings.push({ path: label, kind: 'file-sha256', severity: 'fail', detail: fullHash });
    } else if (gplFileSet.has(fullHash)) {
      findings.push({ path: label, kind: 'file-sha256', severity: 'notice', detail: `GPL: ${fullHash}` });
    }

    if ((rollMap.size > 0 || gplRollMap.size > 0) && data.byteLength >= BLOCK_SIZE) {
      let h = rollingHashInit(data, 0);
      let foundVendor = false;
      let foundGpl = false;
      const limit = data.byteLength - BLOCK_SIZE;
      for (let off = 0; off <= limit; off++) {
        if (off > 0) {
          h = rollingHashStep(h, data[off - 1]!, data[off + BLOCK_SIZE - 1]!);
        }
        if (!foundVendor) {
          const cand = rollMap.get(h);
          if (cand && !isConstantBlock(data, off)) {
            const bh = sha256Hex(data.subarray(off, off + BLOCK_SIZE));
            if (cand.has(bh)) {
              findings.push({ path: label, kind: 'block-4k', severity: 'fail', detail: `offset=${off} sha256=${bh}` });
              foundVendor = true;
            }
          }
        }
        if (!foundGpl) {
          const gcand = gplRollMap.get(h);
          if (gcand && !isConstantBlock(data, off)) {
            const bh = sha256Hex(data.subarray(off, off + BLOCK_SIZE));
            if (gcand.has(bh)) {
              findings.push({
                path: label,
                kind: 'block-4k',
                severity: 'notice',
                detail: `GPL offset=${off} sha256=${bh}`,
              });
              foundGpl = true;
            }
          }
        }
        if (foundVendor && foundGpl) break;
      }
    }

    const text = decoder.decode(data);
    for (const pat of SECRET_PATTERNS) {
      if (pat.re.test(text)) {
        findings.push({ path: label, kind: 'secret-string', severity: 'fail', detail: pat.name });
      }
    }

    if (depth < 2) {
      const inner = tryDecompress(label, data);
      if (inner) {
        scanBuffer(`${label}#decompressed`, inner, depth + 1);
      }
    }
  };

  for (const file of walkFiles(dir)) {
    scanBuffer(file, readFileSync(file), 0);
  }
  return findings;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let targetDir = '';
  let hashPath = join(import.meta.dir, 'vendor-hashes.json');

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--hashes' && argv[i + 1]) {
      hashPath = argv[++i]!;
    } else if (!targetDir) {
      targetDir = argv[i]!;
    }
  }
  if (!targetDir) {
    console.error('Usage: scan-artifact.ts DIR [--hashes FILE]');
    process.exit(2);
  }
  if (!existsSync(hashPath)) {
    console.error(`[scan-artifact] FAIL: missing hash list ${hashPath}`);
    process.exit(2);
  }

  let manifest: HashManifest;
  try {
    manifest = validateManifest(JSON.parse(readFileSync(hashPath, 'utf8')));
  } catch (err) {
    console.error(`[scan-artifact] FAIL: invalid hash list ${hashPath}: ${(err as Error).message}`);
    process.exit(2);
  }

  const findings = scanDirectory(targetDir, manifest);
  let failed = false;
  for (const f of findings) {
    if (f.severity === 'notice') {
      console.warn(`[scan-artifact] NOTICE ${f.kind}: ${f.path} (${f.detail})`);
    } else {
      console.error(`[scan-artifact] FAIL ${f.kind}: ${f.path} (${f.detail})`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
  console.log(
    `[scan-artifact] OK ${targetDir} (${manifest.files.length} files, ${manifest.blocks4k.length} blocks4k, ${manifest.gplFiles.length} gplFiles)`,
  );
}
