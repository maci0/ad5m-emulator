// Looks inside the file formats a site can ship, so the scanner sees content
// and not only its compressed form. References: PNG (ISO/IEC 15948), WOFF2 (W3C),
// APPNOTE.TXT for zip, glTF 2.0 with EXT_meshopt_compression.
// SPDX-License-Identifier: GPL-2.0-or-later

import { join } from 'node:path';
import { brotliDecompressSync, crc32, inflateRawSync, inflateSync } from 'node:zlib';
import { decodeRect, TRACE_TAG, type TraceRecord, traceRecords } from '../../web/src/twin/trace-records.ts';

export const MAX_OUTPUT = 1 << 30;
const LIMIT = { maxOutputLength: MAX_OUTPUT };

/** A decoded piece. `whole` marks one that is a file of its own. */
export interface Part {
  label: string;
  data: Buffer;
  whole?: boolean;
}

/** A recognised container whose content cannot be decoded. */
export class UndecodableError extends Error {}

const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
// IHDR must come first (13 bytes). Image libraries hold the bare signature.
const PNG_START = Buffer.concat([PNG_MAGIC, Buffer.from('0000000d49484452', 'hex')]);
const ZIP_MAGIC = Buffer.from('504b0304', 'hex');

function ascii(d: Buffer, start: number, end: number): string {
  return d.toString('latin1', start, end);
}

/** Source text with Chinese comments: at least 80 % ASCII, no other control characters. */
function isGbText(d: Buffer): boolean {
  let printable = 0;
  for (const b of d) {
    if ((b >= 0x20 && b < 0x7f) || (b >= 9 && b <= 13)) printable++;
    else if (b < 0x20 || b === 0x7f) return false;
  }
  if (printable < d.length * 0.8) return false;
  try {
    new TextDecoder('gb18030', { fatal: true }).decode(d);
    return true;
  } catch {
    return false;
  }
}

export type FileType = 'plain' | 'container' | 'opaque' | 'unknown';

/**
 * plain: the bytes are the content. container: decoded by this module or by the
 * stream search. opaque: known lossy or special coding that no decoder here
 * reads. unknown: anything else.
 */
export function fileType(path: string, d: Buffer): { type: FileType; name: string } {
  const head = ascii(d, 0, 12);
  if (head.startsWith('\0asm')) return { type: 'plain', name: 'WebAssembly' };
  if (head.startsWith('\x7fELF')) return { type: 'plain', name: 'ELF' };
  // Mach-O with 64 bits, for x86-64 or ARM64.
  if (/^\xcf\xfa\xed\xfe[\x07\x0c]\0\0\x01/.test(head)) return { type: 'plain', name: 'Mach-O' };
  if (head.startsWith('MZ') && d.length >= 64) {
    const at = d.readUInt32LE(60);
    if (ascii(d, at, at + 4) === 'PE\0\0') return { type: 'plain', name: 'PE' };
  }
  if (d.subarray(0, 8).equals(PNG_MAGIC)) return { type: 'container', name: 'PNG' };
  if (d.subarray(0, 4).equals(ZIP_MAGIC)) return { type: 'container', name: 'zip' };
  if (head.startsWith('\x1f\x8b\x08')) return { type: 'container', name: 'gzip' };
  if (head.startsWith('\x28\xb5\x2f\xfd')) return { type: 'container', name: 'zstd' };
  if (/\.br$/i.test(path)) return { type: 'container', name: 'brotli' };
  if (head.startsWith('wOF2')) return { type: 'container', name: 'WOFF2' };
  if (head.startsWith('glTF')) return { type: 'container', name: 'GLB' };
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return { type: 'opaque', name: 'WebP' };
  if (head.startsWith('\xabKTX 20')) return { type: 'opaque', name: 'KTX2' };
  if (head.startsWith('\xff\xd8\xff')) return { type: 'opaque', name: 'JPEG' };
  if (head.startsWith('OggS')) return { type: 'opaque', name: 'Ogg' };
  if (/^ftyp/.test(head.slice(4))) return { type: 'opaque', name: 'MP4 or AVIF' };
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(d);
    if (!text.includes('\0')) return { type: 'plain', name: 'text' };
  } catch {
    if (isGbText(d)) return { type: 'plain', name: 'GB18030 text' };
  }
  return { type: 'unknown', name: 'unknown file type' };
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Decodes the PNG at pos: its text chunks, its samples, and the picture as a
 * bottom-up BGR bitmap and a BGRA framebuffer, the two layouts stock images use.
 */
export function decodePng(d: Buffer, pos: number): Part[] {
  const parts: Part[] = [];
  const idat: Buffer[] = [];
  let header: Buffer | undefined;
  let palette: Buffer = Buffer.alloc(0);
  let p = pos + 8;
  for (;;) {
    if (p + 12 > d.length) throw new UndecodableError('PNG is truncated');
    const length = d.readUInt32BE(p);
    const type = ascii(d, p + 4, p + 8);
    const body = d.subarray(p + 8, p + 8 + length);
    if (body.length !== length) throw new UndecodableError('PNG is truncated');
    p += 12 + length;
    if (type === 'IHDR') header = body;
    else if (type === 'PLTE') palette = body;
    else if (type === 'IDAT' || type === 'fdAT') idat.push(type === 'IDAT' ? body : body.subarray(4));
    else if (type === 'zTXt' || type === 'iCCP') {
      parts.push({ label: type, data: inflateSync(body.subarray(body.indexOf(0) + 2), LIMIT) });
    } else if (type === 'iTXt' && body[body.indexOf(0) + 1] === 1) {
      const language = body.indexOf(0) + 3;
      const text = body.indexOf(0, body.indexOf(0, language) + 1) + 1;
      parts.push({ label: type, data: inflateSync(body.subarray(text), LIMIT) });
    } else if (type === 'acTL') throw new UndecodableError('animated PNG is not supported');
    else if (type === 'IEND') break;
  }
  if (header?.length !== 13) throw new UndecodableError('PNG has no header');
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)];
  const [depth, color, , , interlace] = [...header.subarray(8)] as [number, number, number, number, number];
  const channels = CHANNELS[color];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth) || width * height * 4 > MAX_OUTPUT) {
    throw new UndecodableError('PNG header is not supported');
  }
  const raw = inflateSync(Buffer.concat(idat), LIMIT);
  const bits = channels * depth;
  const bpp = Math.max(1, bits >> 3);
  const samples: Buffer[] = [];
  const bitmap = Buffer.alloc(width * height * 3);
  const frame = Buffer.alloc(width * height * 4);
  const passes: number[][] = interlace
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  let at = 0;
  for (const [x0, y0, dx, dy] of passes as [number, number, number, number][]) {
    const w = Math.ceil((width - x0) / dx);
    const h = Math.ceil((height - y0) / dy);
    if (w <= 0 || h <= 0) continue;
    const stride = Math.ceil((w * bits) / 8);
    let above = Buffer.alloc(stride);
    for (let y = 0; y < h; y++) {
      const filter = raw[at++];
      const row = Buffer.from(raw.subarray(at, at + stride));
      at += stride;
      if (filter === undefined || filter > 4 || row.length !== stride) throw new UndecodableError('PNG data is damaged');
      for (let i = 0; i < stride && filter; i++) {
        const a = i >= bpp ? row[i - bpp]! : 0;
        const b = above[i]!;
        const c = i >= bpp ? above[i - bpp]! : 0;
        let predicted = filter === 1 ? a : filter === 2 ? b : (a + b) >> 1;
        if (filter === 4) {
          const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
          predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        row[i] = row[i]! + predicted;
      }
      above = row;
      samples.push(row);
      const sample = (i: number): number => {
        if (depth === 8) return row[i]!;
        if (depth === 16) return row[i * 2]!;
        return (row[(i * depth) >> 3]! >> (8 - depth - ((i * depth) & 7))) & ((1 << depth) - 1);
      };
      const scale = color !== 3 && depth < 8 ? 255 / ((1 << depth) - 1) : 1;
      for (let x = 0; x < w; x++) {
        const s = x * channels;
        let [r, g, b] = [sample(s) * scale, 0, 0];
        if (color === 3) [r, g, b] = [palette[r * 3] ?? 0, palette[r * 3 + 1] ?? 0, palette[r * 3 + 2] ?? 0];
        else if (color & 2) [g, b] = [sample(s + 1), sample(s + 2)];
        else g = b = r;
        const alpha = color & 4 ? sample(s + channels - 1) * scale : 255;
        const [px, py] = [x0 + x * dx, y0 + y * dy];
        const f = (py * width + px) * 4;
        const m = ((height - 1 - py) * width + px) * 3;
        frame[f] = bitmap[m] = b;
        frame[f + 1] = bitmap[m + 1] = g;
        frame[f + 2] = bitmap[m + 2] = r;
        frame[f + 3] = alpha;
      }
    }
  }
  if (at !== raw.length) throw new UndecodableError('PNG holds more than its picture');
  parts.push({ label: 'samples', data: Buffer.concat(samples) });
  parts.push({ label: 'bitmap', data: bitmap }, { label: 'framebuffer', data: frame });
  return parts;
}

/** A trace chunk (docs/trace-format.md), split into screen pixels and the rest. */
export interface TraceParts {
  rects: number;
  /** All pixels in the layouts of the stock images, as decodePng gives them. */
  pixels: Part[];
  /** Every other byte, record headers included. */
  rest: Buffer;
  /** The payloads of each other record type, joined. */
  payloads: Part[];
}

const TRACE_NAMES = new Map<number, string>(
  Object.entries(TRACE_TAG).map(([name, tag]) => [tag, name.toLowerCase().replace('_', '-')]),
);

/** Returns null unless every byte of d belongs to a well-formed record. */
export function decodeTrace(d: Buffer): TraceParts | null {
  let records: TraceRecord[];
  try {
    records = traceRecords(d);
  } catch {
    return null;
  }
  const rgba: Uint8Array[] = [];
  const frame: Buffer[] = [];
  const bitmap: Buffer[] = [];
  const rest: Buffer[] = [];
  const payloads = new Map<string, Uint8Array[]>();
  let start = 0;
  for (const { tag, payload } of records) {
    const end = payload.byteOffset - d.byteOffset + payload.length;
    if (tag === TRACE_TAG.FB_RECT) {
      const { w, h, rgba: pixels } = decodeRect(payload);
      const swapped = Buffer.from(pixels);
      const rows = Buffer.alloc(w * h * 3);
      for (let i = 0; i < w * h; i++) {
        const [r, g, b] = [pixels[i * 4]!, pixels[i * 4 + 1]!, pixels[i * 4 + 2]!];
        swapped[i * 4] = b;
        swapped[i * 4 + 2] = r;
        const up = ((h - 1 - Math.floor(i / w)) * w + (i % w)) * 3;
        rows[up] = b;
        rows[up + 1] = g;
        rows[up + 2] = r;
      }
      rgba.push(pixels);
      frame.push(swapped);
      bitmap.push(rows);
      rest.push(d.subarray(start, end - pixels.length));
    } else {
      const name = TRACE_NAMES.get(tag)!;
      const same = payloads.get(name);
      if (same) same.push(payload);
      else payloads.set(name, [payload]);
      rest.push(d.subarray(start, end));
    }
    start = end;
  }
  return {
    rects: rgba.length,
    pixels: [
      { label: 'screen', data: Buffer.concat(rgba) },
      { label: 'screen:framebuffer', data: Buffer.concat(frame) },
      { label: 'screen:bitmap', data: Buffer.concat(bitmap) },
    ],
    rest: Buffer.concat(rest),
    payloads: [...payloads].map(([label, parts]) => ({ label, data: Buffer.concat(parts) })),
  };
}

/** Decodes the zip entry whose local header is at pos, or null if it is none. */
export function decodeZipEntry(d: Buffer, pos: number): Part | null {
  if (pos + 30 > d.length) return null;
  const [version, flags, method] = [d.readUInt16LE(pos + 4), d.readUInt16LE(pos + 6), d.readUInt16LE(pos + 8)];
  const [size, nameLength] = [d.readUInt32LE(pos + 18), d.readUInt16LE(pos + 26)];
  const name = ascii(d, pos + 30, pos + 30 + nameLength);
  const body = pos + 30 + nameLength + d.readUInt16LE(pos + 28);
  // The magic also occurs in code that handles zip files.
  if ((version & 0xff) > 63 || !nameLength || /[\0-\x1f]/.test(name) || body > d.length) return null;
  if (name.endsWith('/')) return null;
  if (flags & 1) throw new UndecodableError(`zip entry ${name} is encrypted`);
  if (method === 8) return { label: name, data: inflateRawSync(d.subarray(body), LIMIT), whole: true };
  const unknownSize = size === 0xffffffff || (flags & 8 && size === 0);
  if (method === 0 && !unknownSize) return { label: name, data: d.subarray(body, body + size), whole: true };
  throw new UndecodableError(`zip entry ${name} uses method ${method} or has no size`);
}

/** Throws unless every entry that the list at the end of a zip file names can be decoded. */
export function checkZip(d: Buffer): void {
  const end = d.lastIndexOf(Buffer.from('504b0506', 'hex'));
  if (end < 0 || end + 22 > d.length) throw new UndecodableError('zip has no list of entries');
  let p = d.readUInt32LE(end + 16);
  for (let left = d.readUInt16LE(end + 10); left > 0; left--) {
    if (p + 46 > end || d.readUInt32LE(p) !== 0x02014b50) throw new UndecodableError('zip has a damaged list of entries');
    const at = d.readUInt32LE(p + 42);
    const name = ascii(d, p + 46, p + 46 + d.readUInt16LE(p + 28));
    if (!name.endsWith('/') && (!d.subarray(at, at + 4).equals(ZIP_MAGIC) || !decodeZipEntry(d, at))) throw new UndecodableError(`zip entry ${name} is damaged`);
    p += 46 + d.readUInt16LE(p + 28) + d.readUInt16LE(p + 30) + d.readUInt16LE(p + 32);
  }
  if (p !== end) throw new UndecodableError('zip has a damaged list of entries');
}

/**
 * Decodes the table data of a WOFF2 font. It must be all that the file has:
 * a decompressor stops at the end of its stream and says nothing of the rest.
 */
export function decodeWoff2(d: Buffer): Part {
  const tables = d.readUInt16BE(12);
  const compressed = d.readUInt32BE(20);
  if (ascii(d, 4, 8) === 'ttcf') throw new UndecodableError('WOFF2 collections are not supported');
  let p = 48;
  const base128 = () => {
    let value = 0;
    let byte: number;
    do {
      byte = d[p++] ?? 0;
      value = value * 128 + (byte & 0x7f);
    } while (byte & 0x80);
    return value;
  };
  let size = 0;
  for (let i = 0; i < tables; i++) {
    const flags = d[p++];
    if (flags === undefined) throw new UndecodableError('WOFF2 is truncated');
    const tag = flags & 63;
    const version = flags >> 6;
    if (tag === 63) p += 4;
    let length = base128();
    // glyf (10) and loca (11) are transformed in version 0, others elsewhere.
    if (tag === 10 || tag === 11 ? version === 0 : version !== 0) length = base128();
    size += length;
  }
  const packed = d.subarray(p, p + compressed);
  // With `info` the result has the decoder too, which counts what it has read. The types do not say so.
  const { buffer: data, engine } = brotliDecompressSync(packed, { ...LIMIT, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
  if (data.length !== size) throw new UndecodableError(`WOFF2 has ${data.length} bytes of tables instead of ${size}`);
  const rest = d.subarray(p + engine.bytesWritten);
  if (engine.bytesWritten !== compressed || rest.length > 3 || rest.some((b) => b !== 0)) {
    throw new UndecodableError('WOFF2 has other data behind its tables');
  }
  return { label: 'tables', data };
}

interface MeshoptDecoder {
  ready: Promise<void>;
  decodeGltfBuffer(out: Uint8Array, count: number, stride: number, src: Uint8Array, mode: string, filter?: string): void;
}

interface Compressed {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride: number;
  count: number;
  mode: string;
  filter?: string;
}

interface Gltf {
  buffers?: { uri?: string; extensions?: Record<string, { fallback?: boolean }> }[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number; extensions?: Record<string, Compressed> }[];
  images?: { bufferView?: number; name?: string }[];
  extensionsUsed?: string[];
}

const MESHOPT = ['EXT_meshopt_compression', 'KHR_meshopt_compression'];
let meshopt: Promise<MeshoptDecoder> | undefined;

/** The decoder three.js ships. It is there wherever the site is built. */
function loadMeshopt(): Promise<MeshoptDecoder> {
  meshopt ??= (async () => {
    const path = join(import.meta.dir, '../../web/node_modules/three/examples/jsm/libs/meshopt_decoder.module.js');
    const { MeshoptDecoder } = (await import(path)) as { MeshoptDecoder: MeshoptDecoder };
    await MeshoptDecoder.ready;
    return MeshoptDecoder;
  })().catch(() => {
    throw new UndecodableError('GLB uses meshopt, and web/node_modules/three is not installed');
  });
  return meshopt;
}

/** Fails if a view leaves the data, or if there is data that no view names. */
function checkViews(bin: Buffer, views: { start: number; end: number }[]): void {
  let seen = 0;
  for (const { start, end } of [...views, { start: bin.length, end: bin.length }].sort((a, b) => a.start - b.start)) {
    if (!(start >= 0 && end >= start && end <= bin.length)) throw new UndecodableError('GLB has a view outside its data');
    // Views start at multiples of 4 bytes, or of 16.
    if (start - seen > 15 || bin.subarray(seen, Math.max(seen, start)).some((b) => b !== 0)) {
      throw new UndecodableError(`GLB has data that no view names, from byte ${seen} on`);
    }
    seen = Math.max(seen, end);
  }
}

/** Decodes the meshopt streams of a GLB and lists its images. */
export async function decodeGlb(d: Buffer): Promise<Part[]> {
  let json: Gltf | undefined;
  let bin: Buffer | undefined;
  if (d.length < 12 || d.readUInt32LE(8) !== d.length) throw new UndecodableError('GLB has another length than it says');
  for (let p = 12; p < d.length; ) {
    if (p + 8 > d.length || p + 8 + d.readUInt32LE(p) > d.length) throw new UndecodableError('GLB is cut off');
    const length = d.readUInt32LE(p);
    const type = ascii(d, p + 4, p + 8);
    const body = d.subarray(p + 8, p + 8 + length);
    if (type === 'JSON' && !json) json = JSON.parse(body.toString('utf8')) as Gltf;
    else if (type === 'BIN\0' && !bin) bin = body;
    else throw new UndecodableError('GLB has an unknown or second chunk');
    p += 8 + length;
  }
  if (!json) throw new UndecodableError('GLB has no JSON chunk');
  bin ??= Buffer.alloc(0);
  const known = [...MESHOPT, 'KHR_mesh_quantization'];
  const other = (json.extensionsUsed ?? []).filter((e) => /compression|draco|spz/i.test(e) && !known.includes(e));
  if (other.length) throw new UndecodableError(`GLB uses ${other.join(', ')}`);

  const views = json.bufferViews ?? [];
  const inBin = views.flatMap((v) => [v, ...MESHOPT.flatMap((e) => v.extensions?.[e] ?? [])]).filter((v) => v.buffer === 0);
  checkViews(bin, inBin.map(({ byteOffset = 0, byteLength }) => ({ start: byteOffset, end: byteOffset + byteLength })));
  const parts: Part[] = [];
  const decoded: Buffer[] = [];
  for (const view of views) {
    const c = MESHOPT.map((e) => view.extensions?.[e]).find((e) => e !== undefined);
    if (!c) continue;
    if (c.buffer !== 0 || c.count * c.byteStride > MAX_OUTPUT) throw new UndecodableError('GLB has an odd meshopt view');
    const out = Buffer.alloc(c.count * c.byteStride);
    const start = c.byteOffset ?? 0;
    const decoder = await loadMeshopt();
    decoder.decodeGltfBuffer(out, c.count, c.byteStride, bin.subarray(start, start + c.byteLength), c.mode, c.filter);
    decoded.push(out);
  }
  if (decoded.length) parts.push({ label: 'meshopt', data: Buffer.concat(decoded) });
  (json.images ?? []).forEach((image, i) => {
    if (image.bufferView === undefined) return; // an external file, scanned on its own
    const view = views[image.bufferView];
    if (view?.buffer !== 0) throw new UndecodableError(`GLB has no data for image ${i}`);
    const start = view.byteOffset ?? 0;
    parts.push({ label: `image${i}`, data: bin.subarray(start, start + view.byteLength), whole: true });
  });
  return parts;
}

/** Offsets of every occurrence of magic. */
function* occurrences(d: Buffer, magic: Buffer): Generator<number> {
  for (let pos = d.indexOf(magic); pos >= 0; pos = d.indexOf(magic, pos + 1)) yield pos;
}

/**
 * Yields what formats.ts can decode in d: PNG pictures and zip entries at any
 * offset, long base64 runs, and WOFF2 or GLB if d is one. An UndecodableError
 * or any other decoder error goes to `failed`.
 */
export async function* decodeFormats(d: Buffer, failed: (detail: string) => void): AsyncGenerator<Part> {
  const attempt = async (label: string, decode: () => Part | Part[] | null | Promise<Part[]>): Promise<Part[]> => {
    try {
      const out = await decode();
      return (Array.isArray(out) ? out : out ? [out] : []).map((p) => ({ ...p, label: `${label}:${p.label}` }));
    } catch (err) {
      failed(`${label}: ${(err as Error).message}`);
      return [];
    }
  };
  for (const pos of occurrences(d, PNG_START)) yield* await attempt(`png@${pos}`, () => decodePng(d, pos));
  for (const pos of occurrences(d, ZIP_MAGIC)) yield* await attempt(`zip@${pos}`, () => decodeZipEntry(d, pos));
  const head = ascii(d, 0, 4);
  if (head === 'wOF2') yield* await attempt('woff2', () => decodeWoff2(d));
  if (head === 'glTF') yield* await attempt('glb', () => decodeGlb(d));
}

const CODE = { other: 0, base64: 1, gap: 2, escape: 3 } as const;
/** What each byte is in base64 text that may be broken into lines or strings. */
const BASE64_CODE = Uint8Array.from({ length: 256 }, (_, c) => {
  const char = String.fromCharCode(c);
  if (/[A-Za-z0-9+/_-]/.test(char)) return CODE.base64;
  if (/[\s"'`,;]/.test(char)) return CODE.gap;
  return char === '\\' ? CODE.escape : CODE.other;
});
/** base64 of a 4 KiB block. */
const MIN_BASE64 = 5461;
/** Shorter lines are taken for prose or code. */
const MIN_LINE = 40;

/**
 * Decodes base64 long enough to hold a 4 KiB block, at any offset of any data.
 * Lines and strings of MIN_LINE characters or more are joined over line breaks,
 * their escapes, quotes, commas and plus signs. A letter before the text can
 * belong to it or not, so all four alignments are decoded.
 */
export function* decodeBase64(d: Buffer): Generator<Part> {
  let lines: Buffer[] = [];
  let size = 0;
  let first = 0;
  function* finish(): Generator<Part> {
    if (size >= MIN_BASE64) {
      const text = Buffer.concat(lines).toString('latin1');
      for (let shift = 0; shift < 4; shift++) yield { label: `base64@${first}${shift ? `+${shift}` : ''}`, data: Buffer.from(text.slice(shift), 'base64') };
    }
    lines = [];
    size = 0;
  }
  let p = 0;
  while (p < d.length) {
    const code = BASE64_CODE[d[p]!]!;
    if (code === CODE.base64) {
      const start = p;
      while (p < d.length && BASE64_CODE[d[p]!] === CODE.base64) p++;
      const line = d.subarray(start, p);
      if (line.length >= MIN_LINE) {
        if (size === 0) first = start;
        lines.push(line);
        size += line.length;
      } else if (size > 0 && !(line.length === 1 && line[0] === 0x2b)) {
        lines.push(line); // a short last line
        size += line.length;
        yield* finish();
      }
    } else {
      if (code === CODE.other && size > 0) yield* finish();
      p += code === CODE.escape ? 2 : 1; // the letter after a backslash is no text
    }
  }
  yield* finish();
}

/** What hex digits or a list of byte values consist of, nested or signed too. "n" is for the escape "\n", "u" for 0x7fu. */
const NUMBER_TEXT = Uint8Array.from({ length: 256 }, (_, c) => Number(/[0-9a-fA-FxXnuU\s,"'\\:[\]{}()-]/.test(String.fromCharCode(c))));
/** Characters of a 4 KiB block in the shortest form, hex without gaps. */
const MIN_NUMBER_TEXT = 8192;

/**
 * A line of a dump: an offset, bytes, and mostly the same as characters. xxd has a colon and two spaces before the
 * characters; hexdump -C and od put them between | or > and leave a wider gap in the middle.
 */
const DUMP_LINE = /^[ \t]*[0-9a-f]{4,16}(?::[ \t]+((?:[0-9a-f]{2}){1,8}(?: (?:[0-9a-f]{2}){1,8})*)(?=  |[ \t]*\r?$)|[ \t]{1,2}([0-9a-f]{2}(?: {1,2}[0-9a-f]{2})*)(?=[ \t]*(?:[|>]|\r?$)))/gim;
/** Of the text that is searched at once. */
const DUMP_WINDOW = 1 << 28;

/** Decodes dumps with offsets, as xxd, hexdump -C and od -t x1 write them. The bytes of all their lines are one part. */
export function* decodeDumps(d: Buffer): Generator<Part> {
  for (let start = 0; start < d.length; start += DUMP_WINDOW) {
    const lines: string[] = [];
    let first = -1;
    for (const m of ascii(d, start, start + DUMP_WINDOW).matchAll(DUMP_LINE)) {
      if (first < 0) first = start + m.index;
      lines.push((m[1] ?? m[2]!).replaceAll(' ', ''));
    }
    const digits = lines.join('');
    if (digits.length >= MIN_NUMBER_TEXT) yield { label: `dump@${first}`, data: Buffer.from(digits, 'hex') };
  }
}

/** Decodes bytes that are written as hex digits or as a list of numbers from -128 to 255, long enough to hold a 4 KiB block. */
export function* decodeNumbers(d: Buffer): Generator<Part> {
  for (let p = 0; p < d.length; p++) {
    const start = p;
    while (p < d.length && NUMBER_TEXT[d[p]!]) p++;
    if (p - start < MIN_NUMBER_TEXT) continue;
    const text = ascii(d, start, p).replace(/\\n/g, '\n');
    // The first digit can belong to it or not.
    const digits = text.replace(/0x|[^0-9a-f]/gi, '');
    for (const shift of [0, 1]) yield { label: `hex@${start}${shift ? '+1' : ''}`, data: Buffer.from(digits.slice(shift, digits.length - ((digits.length - shift) & 1)), 'hex') };
    const values = text.split(/[^0-9a-fx-]+/i).filter((t) => /^(?:0x[0-9a-f]{1,2}|-?\d{1,3})$/i.test(t)).map(Number);
    if (values.length >= MIN_NUMBER_TEXT / 2) yield { label: `numbers@${start}`, data: Buffer.from(values) };
  }
}

const LETTER_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '', '\r\n': '' };
/** An escape of a string in JavaScript or JSON. */
const ESCAPE = /\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2})|(\r\n|[^]))/gi;
/** As the shortest file in the vendor list. */
const MIN_STRING = 64;

/**
 * Decodes strings with escapes, as a bundler or JSON.stringify writes a text file. What lies between two quotes of one
 * kind counts, since a string and the code after it look the same without a parser.
 */
export function* decodeStrings(d: Buffer): Generator<Part> {
  for (const quote of [0x22, 0x27, 0x60]) {
    let start = -1;
    for (let pos = d.indexOf(quote); pos >= 0; pos = d.indexOf(quote, pos + 1)) {
      let slashes = 0;
      while (d[pos - 1 - slashes] === 0x5c) slashes++;
      if (slashes % 2) continue;
      const inside = d.subarray(start, pos);
      const first = start;
      start = pos + 1;
      if (first < 0 || inside.length < MIN_STRING || !inside.includes(0x5c) || inside.some((c) => c < 9 || (c > 13 && c < 32))) continue;
      const text = inside.toString().replace(ESCAPE, (all: string, long?: string, short?: string, byte?: string, letter?: string) => {
        const code = long ?? short ?? byte;
        if (code === undefined) return LETTER_ESCAPES[letter!] ?? letter!;
        return parseInt(code, 16) > 0x10ffff ? all : String.fromCodePoint(parseInt(code, 16));
      });
      yield { label: `string@${first}`, data: Buffer.from(text) };
      // One character per byte, for data that is no text.
      if (/[\x80-\xff]/.test(text) && !/[^\0-\xff]/.test(text)) yield { label: `string@${first}:bytes`, data: Buffer.from(text, 'latin1') };
    }
  }
}

const XZ_MAGIC = Buffer.from('fd377a585a00', 'hex');
// "BZh", the block size, and the number that starts a block.
const BZIP2_BLOCK = Buffer.from('314159265359', 'hex');

/** Compressed streams in d that no decoder here reads. */
export function* undecodable(d: Buffer): Generator<string> {
  // The stream flags have a CRC32 of their own; programs hold the bare magic.
  for (const pos of occurrences(d, XZ_MAGIC)) {
    if (pos + 12 <= d.length && crc32(d.subarray(pos + 6, pos + 8)) === d.readUInt32LE(pos + 8)) yield `xz@${pos}`;
  }
  for (const pos of occurrences(d, BZIP2_BLOCK)) {
    if (pos >= 4 && /^BZh[1-9]$/.test(ascii(d, pos - 4, pos))) yield `bzip2@${pos - 4}`;
  }
}
