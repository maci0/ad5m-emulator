// Invented firmware packages and their recipes.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

export const VERSIONS = { '5.2.0': 6.5, '5.1.9': 5.25 } as const;
export type Version = keyof typeof VERSIONS;
const CHUNK = 1 << 20;
const sha = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');

/** Every 1 MiB chunk differs, so a chunk in the wrong place is noticed. */
export function pack(version: Version): Buffer {
  const line = sha(Buffer.from(version));
  const out = Buffer.alloc(VERSIONS[version] * CHUNK, line);
  for (let at = 0; at < out.length; at += 4096) out.writeUInt32LE(at, at);
  return out;
}

export const baseRaw = Buffer.from('open source base '.repeat(100)).subarray(0, 1024);
export const basePack = gzipSync(baseRaw);

/** Disk: sectors 0-1 from the base pack, 2-9 from byte 1,048,000 of the package, 10-19 zeros. */
export function recipe(version: Version, sources: { vendor: string; archive: string; local?: string | undefined }, localOnly: boolean): object {
  const data = pack(version);
  const chunks: string[] = [];
  for (let at = 0; at < data.length; at += CHUNK) chunks.push(sha(data.subarray(at, at + CHUNK)));
  return {
    version: 2, sector_size: 512, disk_size: 20 * 512, local_only: localOnly,
    ota: {
      size: data.length, sha256: sha(data), chunk_bytes: CHUNK, chunks,
      sources: sources.local ? [{ id: 'local', label: 'This computer', url: sources.local, kind: 'local' }] : [
        { id: 'flashforge', label: 'FlashForge download server', url: sources.vendor, kind: 'vendor' },
        { id: 'archive', label: 'Firmware archive on GitHub', url: sources.archive, kind: 'archive' },
      ],
    },
    base: {
      compression: 'gzip', chunk_bytes: 1024, pack_size: basePack.length,
      chunks: [{ id: 0, off: 0, comp_len: basePack.length, raw_len: 1024, raw_sha256: sha(baseRaw), comp_sha256: sha(basePack) }],
    },
    extents: [
      { start: 0, count: 2, src: 'base', off: 0 },
      { start: 2, count: 8, src: 'ota', off: 1_048_000 },
      { start: 10, count: 10, src: 'zero', off: 0 },
    ],
  };
}
