#!/usr/bin/env bun
// Scans a built or deployed directory for vendor bytes and secrets:
//   - whole vendor files;
//   - any 4 KiB vendor block, at any byte offset, so any 8,191 consecutive
//     bytes of a listed file are found;
//   - the same inside gzip members, zlib streams, zstd frames, PNG pictures,
//     zip entries, long base64 text, hex dumps, lists of byte values and
//     strings with escapes wherever they start, and in .br, WOFF2 and GLB
//     files, nested up to MAX_DEPTH;
//   - private keys and Wi-Fi credentials.
// A file it cannot look into fails, unless reviewed-files.tsv lists its hash.
// So does an xz or bzip2 stream inside a file.
// Blocks of upstream open source (open-blocks.tsv) give a NOTICE. So do blocks
// of stock start screens, but only in the screen records of a trace chunk that
// approved-recordings.tsv lists; other chunks with screen records fail. So does
// a file that is named like a chunk, or listed in a trace manifest next to it,
// but cannot be read as one. One package is accepted as a whole, by its hash:
// see ACCEPTED.
//
// Exit codes: 0 clean or notices only, 1 a finding, 2 no usable lists or
// nothing to scan.
//
// Usage: bun tools/verify/scan-artifact.ts DIR [--hashes FILE] [--approved FILE]
// SPDX-License-Identifier: GPL-2.0-or-later

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { brotliDecompressSync, constants, crc32, gunzipSync, inflateRawSync, zstdDecompressSync } from 'node:zlib';
import { decodeDepositions, depositionRecords } from '../../web/src/twin/deposition-file.ts';
import { DEPOSITION_FILE, parseManifest } from '../../web/src/twin/trace-records.ts';
import { checkZip, decodeBase64, decodeDumps, decodeFormats, decodeNumbers, decodeStrings, decodeTrace, fileType, MAX_OUTPUT, undecodable } from './formats.ts';
import { BLOCK_SIZE, HashIndex, parseOpenList, type Severity } from './hash-list.ts';

const MAX_DEPTH = 4;
const TEXT_WINDOW = 1 << 20;
const TEXT_OVERLAP = 4096;

export interface ScanFinding {
  path: string;
  kind: 'file' | 'block-4k' | 'open-source' | 'start-screen' | 'recording' | 'secret-string' | 'unchecked' | 'file-type' | 'accepted';
  severity: Severity;
  detail: string;
}

// Quotes can be escaped, in the string of a script. A value of `%s` is a format
// string of wpa_supplicant, not a name.
const SECRET_PATTERNS: { name: string; re: RegExp }[] = [
  { name: 'private-key', re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY(?: BLOCK)?-----/ },
  // In quotes the password, without them its 64 hex digits from wpa_passphrase.
  { name: 'wpa-psk', re: /psk\s*=\s*(?:\\*"[^"\\]{8,}\\*"|[0-9a-fA-F]{64}(?![0-9a-fA-F]))/ },
  { name: 'wpa-passphrase', re: /wpa_passphrase\s*=\s*(?!%)[!-~][ -~]{7}/ },
  { name: 'wifi-ssid', re: /ssid\s*=\s*\\*"(?!%s\\*")[^"\\]{2,}\\*"/ },
  // hostapd.conf. AD5M-Twin is the name that build_disk.py and the overlay give.
  { name: 'wifi-ssid', re: /(?:^|\n)[ \t]*ssid=(?!AD5M-Twin\s)[^\s"'%$<,();](?:[^\r\n"'%$<,();\0]*[^\s"'%$<,();\0])[ \t]*(?:\r?\n|$)/ },
  // Names the user of the computer that built the file. web_user is the home
  // directory in Emscripten's own file system; the others are the examples in
  // NumPy's lib/_datasource.py and lib/utils.py.
  { name: 'build-path', re: /\/(?:home|Users)\/(?!web_user\b|guido\b|alex\/(?:home\/guido\/|\n)|user\/(?:data\/dir\/|\.ssh\/id_dsa))[\w.-]+/ },
];

/** Files no decoder here can read, accepted by hash: SHA-256 -> origin. */
export type Reviewed = Map<string, string>;

/** Reads reviewed-files.tsv: sha256, name, origin, licence. */
export function parseReviewed(text: string): Reviewed {
  const [header, ...rows] = text.split('\n').filter((l) => l && !l.startsWith('#'));
  if (header !== 'sha256\tname\torigin\tlicence') throw new Error('reviewed list has an unknown header');
  return new Map(
    rows.map((row) => {
      const f = row.split('\t');
      if (f.length !== 4 || !f.every((v) => v.trim()) || !/^[0-9a-f]{64}$/.test(f[0]!)) {
        throw new Error(`reviewed entry is incomplete: ${row}`);
      }
      return [f[0]!, `${f[2]}, ${f[3]}`];
    }),
  );
}

/**
 * Files that are not looked into although they hold vendor files: SHA-256 -> decision. Only for a file as it lies in the
 * directory, never for the same bytes inside another one. A new version needs a new decision.
 */
export const ACCEPTED: ReadonlyMap<string, string> = new Map([
  ['7b1c9f3849d39acfdaa7aa1ee526045e1b85f7c1f7d890e2d6432cb2c2da7992', 'Forge-X 1.4.2, 2026-12-25, Marcel W. Wysocki, see docs/provenance.md'],
]);

/** Trace chunks that may show stock start screens: SHA-256 -> decision. */
export type Approved = Map<string, string>;

/** Reads approved-recordings.tsv. */
export function parseApproved(text: string): Approved {
  const [header, ...rows] = text.split('\n').filter((l) => l && !l.startsWith('#'));
  if (header !== 'sha256\tname\tdecision_date\tdecided_by\treason') throw new Error('approved list has an unknown header');
  return new Map(
    rows.map((row) => {
      const f = row.split('\t');
      const complete = f.length === 5 && f.every((v) => v.trim());
      if (!complete || !/^[0-9a-f]{64}$/.test(f[0]!) || !/^\d{4}-\d\d-\d\d$/.test(f[2]!)) {
        throw new Error(`approved entry is incomplete: ${row}`);
      }
      return [f[0]!, `${f[2]}, ${f[3]}`];
    }),
  );
}

/** Files below dir, sorted by name. Links are followed; one without a target goes to `dangling`. */
function walkFiles(dir: string, dangling: string[] = []): string[] {
  return readdirSync(dir).sort().flatMap((entry) => {
    const full = join(dir, entry);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st) dangling.push(full);
    return st?.isDirectory() ? walkFiles(full, dangling) : st?.isFile() ? [full] : [];
  });
}

/** Offset of the deflate data of a gzip member at pos, or -1 (RFC 1952). */
function gzipBody(d: Uint8Array, pos: number): number {
  const flags = d[pos + 3];
  if (flags === undefined || flags & 0xe0) return -1;
  let p = pos + 10;
  if (flags & 4) p += 2 + (d[p] ?? 0) + (d[p + 1] ?? 0) * 256;
  for (const bit of [8, 16]) {
    if (flags & bit) {
      p = d.indexOf(0, p) + 1;
      if (p === 0) return -1;
    }
  }
  if (flags & 2) p += 2;
  return p < d.length ? p : -1;
}

/** End offset of the zstd frame at pos, or -1 (RFC 8878). */
function zstdEnd(d: Uint8Array, pos: number): number {
  const desc = d[pos + 4];
  if (desc === undefined) return -1;
  const single = (desc >> 5) & 1;
  const sizeCode = desc >> 6;
  let p = pos + 5 + (single ? 0 : 1) + [0, 1, 2, 4][desc & 3]! + (sizeCode ? 1 << sizeCode : single);
  for (;;) {
    if (p + 3 > d.length) return -1;
    const header = d[p]! | (d[p + 1]! << 8) | (d[p + 2]! << 16);
    const type = (header >> 1) & 3;
    if (type === 3) return -1;
    p += 3 + (type === 1 ? 1 : header >> 3);
    if (header & 1) break;
  }
  p += desc & 4 ? 4 : 0;
  return p <= d.length ? p : -1;
}

/** End offset of the gzip member whose deflate data starts at body, or -1. */
function gzipEnd(d: Buffer, body: number, out: Uint8Array): number {
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(out));
  trailer.writeUInt32LE(out.length % 2 ** 32, 4);
  const at = d.indexOf(trailer, body);
  return at < 0 ? -1 : at + 8;
}

interface Stream {
  label: string;
  start: number;
  end: number;
  data: Buffer;
}

/** Attempts to read zlib data in one turn of the event loop. */
const TURN = 1024;

/**
 * Decodes every compressed stream in data. Members and frames that follow each
 * other directly are one stream, as gzip and zstd define it, so content that
 * crosses a member border stays whole. Oversized ones go to `failed`.
 */
async function* streams(path: string, data: Buffer, failed: (detail: string) => void): AsyncGenerator<Stream> {
  const attempt = (label: string, decode: () => Uint8Array): Uint8Array | null => {
    try {
      return decode();
    } catch (err) {
      if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') failed(`${label} expands to more than ${MAX_OUTPUT} bytes`);
      return null; // a chance match of the magic bytes
    }
  };
  /** Returns the output and end of the member at pos; end is -1 if cut off. */
  type Member = (pos: number) => { out: Uint8Array; end: number } | null;
  const gzip: Member = (pos) => {
    const body = gzipBody(data, pos);
    if (body < 0) return null;
    // SYNC_FLUSH returns what a truncated member still holds.
    const options = { maxOutputLength: MAX_OUTPUT, finishFlush: constants.Z_SYNC_FLUSH };
    const out = attempt(`gzip@${pos}`, () => inflateRawSync(data.subarray(body), options));
    return out && { out, end: gzipEnd(data, body, out) };
  };
  const zstd: Member = (pos) => {
    const end = zstdEnd(data, pos);
    if (end < 0) return null;
    const out = attempt(`zstd@${pos}`, () => zstdDecompressSync(data.subarray(pos, end), { maxOutputLength: MAX_OUTPUT }));
    return out && { out, end };
  };
  for (const [name, magic, decode] of [
    ['gzip', Buffer.from([0x1f, 0x8b, 8]), gzip],
    ['zstd', Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), zstd],
  ] as const) {
    let pos = data.indexOf(magic);
    while (pos >= 0) {
      const start = pos;
      const label = `${name}@${start}`;
      const parts: Uint8Array[] = [];
      let size = 0;
      let end = start;
      while (end >= 0 && data.subarray(end, end + magic.length).equals(magic)) {
        const member = decode(end);
        if (!member) break;
        parts.push(member.out);
        size += member.out.length;
        end = member.end;
        if (size > MAX_OUTPUT) {
          failed(`${label} expands to more than ${MAX_OUTPUT} bytes`);
          parts.length = 0;
          break;
        }
      }
      if (parts.length) yield { label, start, end, data: Buffer.concat(parts) };
      pos = data.indexOf(magic, Math.max(end, start + 1));
    }
  }
  // RFC 1950: method 8 with a window of up to 32 KiB, and the header is a multiple of 31. Most chance matches are no
  // deflate data. SYNC_FLUSH as for gzip; a wrong checksum hides nothing either.
  let tried = 0;
  for (let pos = 0; pos + 2 < data.length; pos++) {
    const [method, flags] = [data[pos]!, data[pos + 1]!];
    if ((method & 0x8f) !== 8 || flags & 0x20 || (method * 256 + flags) % 31 !== 0) continue;
    // A failed attempt gives its memory back only between two turns of the event loop.
    if (++tried % TURN === 0) await Bun.sleep(0);
    const out = attempt(`zlib@${pos}`, () => inflateRawSync(data.subarray(pos + 2), { maxOutputLength: MAX_OUTPUT, finishFlush: constants.Z_SYNC_FLUSH }));
    // Too short for a block, and the raw bytes are searched anyway.
    if (out && out.length >= BLOCK_SIZE) yield { label: `zlib@${pos}`, start: pos, end: -1, data: Buffer.from(out) };
  }
  if (/\.br$/i.test(path)) {
    const out = attempt('brotli', () => brotliDecompressSync(data, { maxOutputLength: MAX_OUTPUT }));
    if (out) yield { label: 'brotli', start: 0, end: data.length, data: Buffer.from(out) };
  }
}

/**
 * A recording the scanner cannot read would hide its screen records, so every
 * file that claims to be a chunk must be in `chunks`, and a manifest that
 * promises a screen must have screen records.
 */
function checkRecordings(files: string[], chunks: ReadonlyMap<string, number>): ScanFinding[] {
  const findings: ScanFinding[] = [];
  const fail = (path: string, detail: string) => findings.push({ path, kind: 'recording', severity: 'fail', detail });
  const claimed = new Set(files.filter((f) => /^chunk-\d+\.bin\.gz$/i.test(basename(f))));
  /** Deposition files that equal the records of their chunks. */
  const proven = new Set<string>();
  const unpack = (path: string) => gunzipSync(readFileSync(path), { maxOutputLength: MAX_OUTPUT });
  for (const path of files.filter((f) => /\.json$/i.test(f))) {
    const text = readFileSync(path, 'utf8');
    if (!text.includes('ad5m-trace')) continue;
    try {
      const manifest = parseManifest(JSON.parse(text));
      const listed = manifest.chunks.map((c) => join(dirname(path), c.file));
      for (const file of listed) {
        if (files.includes(file)) claimed.add(file);
        else fail(path, `unreadable recording: ${basename(file)} is missing`);
      }
      if (manifest.framebuffer === 'recorded' && !listed.some((file) => chunks.get(file))) {
        fail(path, 'unreadable recording: the manifest promises a screen, but no screen record was found');
      }
      if (manifest.deposition && listed.every((file) => chunks.has(file))) {
        const file = join(dirname(path), manifest.deposition.file);
        const held = decodeDepositions(unpack(file), manifest.deposition.count);
        if (Buffer.compare(held, depositionRecords(listed.map(unpack))) === 0) proven.add(file);
      }
    } catch (err) {
      fail(path, `unreadable recording: ${(err as Error).message}`);
    }
  }
  for (const path of files) {
    if (basename(path).toLowerCase() === DEPOSITION_FILE && !proven.has(path)) fail(path, 'unreadable recording: does not equal the deposition records of a recording');
  }
  for (const path of claimed) if (!chunks.has(path)) fail(path, 'unreadable recording: not a well-formed trace chunk');
  return findings;
}

export async function scanDirectory(
  dir: string,
  index: HashIndex,
  reviewed: Reviewed = new Map(),
  approved: Approved = new Map(),
  accepted: ReadonlyMap<string, string> = ACCEPTED,
): Promise<ScanFinding[]> {
  const findings: ScanFinding[] = [];
  /** Files that decode as a trace chunk, with their number of screen records. */
  const chunks = new Map<string, number>();

  /**
   * whole: data is a file, not a stretch of a disk or a decoded stream.
   * decision: data is the pixels of an approved recording.
   */
  const scanBuffer = async (
    path: string, data: Buffer, depth: number, whole: boolean, decision?: string,
  ): Promise<void> => {
    const add = (kind: ScanFinding['kind'], severity: Severity, detail: string) =>
      findings.push({ path, kind, severity, detail });

    if (whole) {
      const { type, name } = fileType(path, data);
      if (type === 'opaque' || type === 'unknown') {
        const origin = reviewed.get(createHash('sha256').update(data).digest('hex'));
        add('file-type', origin ? 'notice' : 'fail', `${name}, ${origin ? `reviewed: ${origin}` : 'cannot be looked into'}`);
      }
    }

    const file = index.file(data);
    if (file) add('file', file, 'whole file');

    // One finding per severity, open-source component and approval.
    const groups = new Map<string, { kind: ScanFinding['kind']; severity: Severity; what: string; first: number; count: number }>();
    index.scan(data, ({ offset, severity: listed, open, screen }) => {
      const accepted = screen && !open && decision !== undefined;
      const severity = accepted ? 'notice' : listed;
      const what = accepted ? `approved ${decision}, ` : open ? `${open.component} ${open.version} (${open.licence}), ` : '';
      const key = severity + what;
      const group = groups.get(key);
      if (group) group.count++;
      else groups.set(key, { kind: accepted ? 'start-screen' : open ? 'open-source' : 'block-4k', severity, what, first: offset, count: 1 });
    });
    for (const g of [...groups.values()].sort((a, b) => (a.severity < b.severity ? -1 : 1))) {
      add(g.kind, g.severity, `${g.what}${g.count} blocks, first at offset ${g.first}`);
    }

    const missing = new Set(SECRET_PATTERNS);
    for (let pos = 0; pos < data.length && missing.size; pos += TEXT_WINDOW) {
      const text = data.toString('latin1', pos, pos + TEXT_WINDOW + TEXT_OVERLAP);
      for (const pattern of missing) {
        if (pattern.re.test(text)) {
          missing.delete(pattern);
          add('secret-string', 'fail', pattern.name);
        }
      }
    }

    let reported = false;
    const unchecked = (detail: string) => {
      reported = true;
      add('unchecked', 'fail', detail);
    };
    const tooDeep = () => {
      if (depth < MAX_DEPTH) return false;
      unchecked(`content nested deeper than ${MAX_DEPTH}`);
      return true;
    };
    /** Bytes at the start that are one intact stream. */
    let covered = 0;
    let decoded = false;
    for await (const stream of streams(path, data, unchecked)) {
      if (stream.start === 0) {
        covered = Math.max(0, stream.end);
        decoded = true;
      }
      if (tooDeep()) return;
      const inner = `${path}#${stream.label}`;
      // Only a file that is one gzip stream from end to end can be a chunk.
      const isFile = depth === 0 && stream.start === 0 && stream.end === data.length;
      const trace = isFile && stream.label === 'gzip@0' ? decodeTrace(stream.data) : null;
      if (trace) chunks.set(path, trace.rects);
      if (!trace?.rects) {
        await scanBuffer(inner, stream.data, depth + 1, false);
        continue;
      }
      const consent = approved.get(createHash('sha256').update(data).digest('hex'));
      if (!consent) add('recording', 'fail', `${trace.rects} screen records, not in approved-recordings.tsv`);
      for (const part of trace.pixels) await scanBuffer(`${inner}:${part.label}`, part.data, depth + 1, false, consent);
      await scanBuffer(inner, trace.rest, depth + 1, false);
      for (const part of trace.payloads) await scanBuffer(`${inner}:${part.label}`, part.data, depth + 1, false);
    }
    // A first member that decodes says nothing about what follows.
    if (whole && decoded && covered < data.length && ['gzip', 'zstd'].includes(fileType(path, data).name)) {
      unchecked(covered ? `not a compressed stream from byte ${covered} on` : 'cut off or damaged');
    }
    for (const label of undecodable(data)) unchecked(`${label} cannot be looked into`);

    // Pictures and archives in compressed bytes are fragments of the content
    // decoded above.
    if (covered < data.length) {
      const archive = whole && ['zip', 'GLB'].includes(fileType(path, data).name);
      for await (const part of decodeFormats(data, unchecked)) {
        if (tooDeep()) return;
        if (/^(png@0|zip@0|woff2|glb):/.test(part.label)) decoded = true;
        await scanBuffer(`${path}#${part.label}`, part.data, depth + 1, archive && part.whole === true);
      }
    }
    if (whole && decoded && !reported && fileType(path, data).name === 'zip') {
      try {
        checkZip(data);
      } catch (err) {
        unchecked((err as Error).message);
      }
    }
    // A header alone does not make a container.
    if (whole && !decoded && !reported && (fileType(path, data).type === 'container' || (depth === 0 && /\.(gz|br|zst)$/i.test(path)))) {
      unchecked('cannot be decompressed');
    }
    for (const decode of [decodeBase64, decodeNumbers, decodeDumps, decodeStrings]) {
      for (const part of decode(data)) {
        if (tooDeep()) return;
        await scanBuffer(`${path}#${part.label}`, part.data, depth + 1, false);
      }
    }
  };

  const dangling: string[] = [];
  const files = walkFiles(dir, dangling);
  for (const path of dangling) findings.push({ path, kind: 'unchecked', severity: 'fail', detail: 'link without a target' });
  for (const path of files) {
    const data = readFileSync(path);
    const decision = accepted.get(createHash('sha256').update(data).digest('hex'));
    if (decision === undefined) await scanBuffer(path, data, 0, true);
    else findings.push({ path, kind: 'accepted', severity: 'notice', detail: decision });
  }
  findings.push(...checkRecordings(files, chunks));
  return findings;
}

async function main(argv: string[]): Promise<number> {
  let dir = '';
  let hashPath = join(import.meta.dir, 'vendor-hashes.bin');
  let approvedPath = join(import.meta.dir, 'approved-recordings.tsv');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--hashes') hashPath = argv[++i] ?? '';
    else if (argv[i] === '--approved') approvedPath = argv[++i] ?? '';
    else dir = argv[i]!;
  }
  if (!dir) {
    console.error('Usage: scan-artifact.ts DIR [--hashes FILE] [--approved FILE]');
    return 2;
  }
  let index: HashIndex;
  let count: number;
  let reviewed: Reviewed;
  let approved: Approved;
  try {
    const open = parseOpenList(readFileSync(join(import.meta.dir, 'open-blocks.tsv'), 'utf8'));
    index = new HashIndex(readFileSync(hashPath), open);
    reviewed = parseReviewed(readFileSync(join(import.meta.dir, 'reviewed-files.tsv'), 'utf8'));
    approved = parseApproved(readFileSync(approvedPath, 'utf8'));
    count = walkFiles(dir).length;
    if (count === 0) throw new Error(`${dir} has no files`);
  } catch (err) {
    console.error(`[scan-artifact] FAIL: ${(err as Error).message}`);
    return 2;
  }
  const findings = await scanDirectory(dir, index, reviewed, approved);
  for (const f of findings) {
    console.error(`[scan-artifact] ${f.severity === 'fail' ? 'FAIL' : 'NOTICE'} ${f.kind}: ${f.path} (${f.detail})`);
  }
  if (findings.some((f) => f.severity === 'fail')) return 1;
  console.log(`[scan-artifact] OK ${dir}: ${count} files against ${index.fileCount} file and ${index.blockCount} block hashes`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
