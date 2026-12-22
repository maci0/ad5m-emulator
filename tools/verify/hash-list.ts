// The vendor hash list: truncated hashes of vendor files and of every 4 KiB
// block in them. It holds no vendor bytes.
//
// Layout, little endian:
//   8 bytes   magic "AD5MVH04"
//   5 x u32   counts: files, GPL files, blocks, GPL blocks, screen blocks
//   files     8-byte truncated SHA-256 each, sorted
//   blocks    u32 rolling hash and 8-byte truncated SHA-256 each, sorted
//
// Screen blocks occur only in the stock start screens (gen-vendor-hashes.ts).
// They fail like other blocks, except in an approved recording.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

export const BLOCK_SIZE = 4096;
const MAGIC = 'AD5MVH04';
const HEADER_SIZE = 28;
const FILE_RECORD = 8;
const BLOCK_RECORD = 12;
const ROLL_BASE = 131;

// ROLL_BASE^BLOCK_SIZE mod 2^32
const ROLL_POW = (() => {
  let p = 1;
  for (let i = 0; i < BLOCK_SIZE; i++) p = Math.imul(p, ROLL_BASE);
  return p;
})();

export function rollingHashInit(buf: Uint8Array, offset = 0): number {
  let h = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) h = (Math.imul(h, ROLL_BASE) + buf[offset + i]!) | 0;
  return h >>> 0;
}

/** First 8 bytes of the SHA-256, as hex. */
export function shortSha(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 16);
}

/**
 * True for blocks without identifying content: one byte, or one 2- or 4-byte
 * pixel, repeated. Raw screen images in the OTA are full of them.
 */
export function isFillBlock(buf: Uint8Array, offset = 0): boolean {
  for (let i = 4; i < BLOCK_SIZE; i++) {
    if (buf[offset + i] !== buf[offset + i - 4]) return false;
  }
  return true;
}

export interface HashSets {
  files: Set<string>;
  gplFiles: Set<string>;
  /** Short SHA-256 -> rolling hash. */
  blocks: Map<string, number>;
  gplBlocks: Map<string, number>;
  screenBlocks: Map<string, number>;
}

export function emptySets(): HashSets {
  return { files: new Set(), gplFiles: new Set(), blocks: new Map(), gplBlocks: new Map(), screenBlocks: new Map() };
}

export function encodeHashList(sets: HashSets): Uint8Array {
  const fileLists = [sets.files, sets.gplFiles].map((s) => [...s].sort());
  const blockLists = [sets.blocks, sets.gplBlocks, sets.screenBlocks].map((m) =>
    [...m].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)),
  );
  const count = (lists: unknown[][]) => lists.reduce((n, l) => n + l.length, 0);
  const out = Buffer.alloc(HEADER_SIZE + count(fileLists) * FILE_RECORD + count(blockLists) * BLOCK_RECORD);
  out.write(MAGIC, 0, 'latin1');
  [...fileLists, ...blockLists].forEach((l, i) => out.writeUInt32LE(l.length, 8 + i * 4));
  let pos = HEADER_SIZE;
  for (const sha of fileLists.flat()) pos += out.write(sha, pos, 'hex');
  for (const [sha, roll] of blockLists.flat()) {
    pos = out.writeUInt32LE(roll, pos);
    pos += out.write(sha, pos, 'hex');
  }
  return out;
}

export type Severity = 'fail' | 'notice';

/** Upstream open-source bytes that vendor files contain too. */
export interface OpenEntry {
  block: string;
  component: string;
  version: string;
  licence: string;
  source: string;
  archiveSha256: string;
  derivation: string;
}

const OPEN_COLUMNS = ['block', 'component', 'version', 'licence', 'source', 'archive_sha256', 'derivation'];

export function encodeOpenList(entries: OpenEntry[]): string {
  const rows = entries.map((e) =>
    [e.block, e.component, e.version, e.licence, e.source, e.archiveSha256, e.derivation].join('\t'),
  );
  return `${[
    '# Written by derive-open-blocks.ts. Do not edit, and never copy a hash from a scan.',
    OPEN_COLUMNS.join('\t'),
    ...rows.sort(),
  ].join('\n')}\n`;
}

/** Reads open-blocks.tsv. Throws if any entry lacks part of its evidence. */
export function parseOpenList(text: string): OpenEntry[] {
  const [header, ...rows] = text.split('\n').filter((l) => l && !l.startsWith('#'));
  if (header !== OPEN_COLUMNS.join('\t')) throw new Error('allowlist has an unknown header');
  return rows.map((row) => {
    const f = row.split('\t');
    const [block, component, version, licence, source, archiveSha256, derivation] = f as [
      string, string, string, string, string, string, string,
    ];
    const complete = f.length === OPEN_COLUMNS.length && f.every((v) => v.trim());
    if (!complete || !/^[0-9a-f]{16}$/.test(block) || !/^[0-9a-f]{64}$/.test(archiveSha256) || !source.startsWith('https://')) {
      throw new Error(`allowlist entry is incomplete: ${row}`);
    }
    return { block, component, version, licence, source, archiveSha256, derivation };
  });
}

export interface BlockHit {
  offset: number;
  severity: Severity;
  sha: string;
  /** Set if the block is upstream open source. */
  open?: OpenEntry;
  /** The block occurs only in stock start screens. */
  screen: boolean;
}

/** Lookup structure for scanning. Throws on a damaged or empty list. */
export class HashIndex {
  readonly fileCount: number;
  readonly blockCount: number;
  private readonly files = new Map<string, Severity>();
  private readonly open: Map<string, OpenEntry>;
  private readonly screens = new Set<string>();
  private readonly blocks = new Map<number, Map<string, Severity>>();
  // One bit per value of the top 24 bits of the rolling hash.
  private readonly filter = new Uint8Array(1 << 21);

  constructor(raw: Uint8Array, open: OpenEntry[] = []) {
    this.open = new Map(open.map((e) => [e.block, e]));
    const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (buf.length < HEADER_SIZE || buf.toString('latin1', 0, 8) !== MAGIC) throw new Error('not a vendor hash list');
    const counts = [0, 1, 2, 3, 4].map((i) => buf.readUInt32LE(8 + i * 4)) as [number, number, number, number, number];
    this.fileCount = counts[0] + counts[1];
    this.blockCount = counts[2] + counts[3] + counts[4];
    if (counts[0] === 0 || counts[2] === 0) throw new Error('hash list is empty');
    if (buf.length !== HEADER_SIZE + this.fileCount * FILE_RECORD + this.blockCount * BLOCK_RECORD) {
      throw new Error('hash list is truncated');
    }
    let pos = HEADER_SIZE;
    for (let i = 0; i < this.fileCount; i++, pos += FILE_RECORD) {
      this.files.set(buf.toString('hex', pos, pos + 8), i < counts[0] ? 'fail' : 'notice');
    }
    for (let i = 0; i < this.blockCount; i++, pos += BLOCK_RECORD) {
      const roll = buf.readUInt32LE(pos);
      let same = this.blocks.get(roll);
      if (!same) this.blocks.set(roll, (same = new Map()));
      const sha = buf.toString('hex', pos + 4, pos + 12);
      const gpl = i >= counts[2] && i < counts[2] + counts[3];
      same.set(sha, gpl ? 'notice' : 'fail');
      if (i >= counts[2] + counts[3]) this.screens.add(sha);
      this.filter[roll >>> 11]! |= 1 << ((roll >>> 8) & 7);
    }
  }

  file(data: Uint8Array): Severity | undefined {
    return this.files.get(shortSha(data));
  }

  /** Calls back for every listed block in data, at any byte offset. */
  scan(data: Uint8Array, hit: (hit: BlockHit) => void): void {
    const last = data.length - BLOCK_SIZE;
    if (last < 0) return;
    const filter = this.filter;
    let h = rollingHashInit(data) | 0;
    for (let off = 0; ; off++) {
      if ((filter[h >>> 11]! >> ((h >>> 8) & 7)) & 1) {
        const same = this.blocks.get(h >>> 0);
        if (same) {
          const sha = shortSha(data.subarray(off, off + BLOCK_SIZE));
          const severity = same.get(sha);
          const open = this.open.get(sha);
          const screen = this.screens.has(sha);
          if (severity) hit(open ? { offset: off, severity: 'notice', sha, open, screen } : { offset: off, severity, sha, screen });
        }
      }
      if (off === last) return;
      h = (Math.imul(h, ROLL_BASE) - Math.imul(data[off]!, ROLL_POW) + data[off + BLOCK_SIZE]!) | 0;
    }
  }
}
