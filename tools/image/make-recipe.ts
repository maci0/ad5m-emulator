#!/usr/bin/env bun
// Converts a raw AD5M eMMC disk.img into recipe.json and base.pack.
//
// The recipe covers the disk with extents counted in 512-byte sectors:
//   {"start": <sector>, "count": <sectors>, "src": "zero"|"base"|"ota", "off": <byte>}
//
// Files are matched to OTA members by content hash and mapped through the file
// system's own block map. Tar pads members with zeros to 512 bytes, so the last
// partial block of a file is OTA sectors followed by zero sectors. Each OTA
// range is compared with the disk byte for byte.
//
// Whatever is left goes to base.pack and needs a reason to be there: filesystem
// metadata, bytes this tool generated, or a file listed in an open-source
// manifest. Anything else stops the run unless --allow-local is given.
// SPDX-License-Identifier: GPL-2.0-or-later

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { BaseChunkMeta, DiskRecipe, RecipeExtent } from '../../web/src/disk/resolver.ts';
import { inspect } from './add-ons.ts';
import { options, run, UsageError } from './args.ts';
import { GENERATED_FILES, loadBootArea, normRel } from './build-disk.ts';
import { byText, dataRanges, type FileMap, mapPartition, pread, readFile, readGpt } from './fsmap.ts';
import * as geo from './geometry.ts';
import { globPattern, isGlob } from './glob.ts';
import { readTar, writeAll } from './tar.ts';

const SECTOR = geo.SECTOR_SIZE;
const BLOCK_SIZE = 4096;
const ZERO_BLOCK = Buffer.alloc(BLOCK_SIZE);
const DEFAULT_CHUNK_BYTES = 512 * 1024;
const OTA_HASH_CHUNK_BYTES = 1024 * 1024;
export const DEFAULT_MANIFEST = join(import.meta.dir, 'open-source.tsv');
/** Hashes of the only boot area that may be published. */
export const BOOT_AREA_MANIFEST = join(import.meta.dir, 'boot-area.tsv');
const BOOT_AREA_PREFIX = 'boot-area/';
const MANIFEST_COLUMNS = ['path', 'component', 'version', 'licence', 'source'] as const;

// Where the visitor's browser gets the package, in order of preference: first
// FlashForge's own server (no CORS headers when measured 2026-12-22), then a
// public archive with CORS, pinned to a commit.
const VENDOR_URL = 'https://flashforge-resource.oss-us-east-1.aliyuncs.com/AD5MP%E5%9B%BA%E4%BB%B6/';
const ARCHIVE_URL = 'https://raw.githubusercontent.com/maci0/ff5adm-fw-archive/93730a6e6936632ea4c2c8ca62b6a869023a7420/blobs/stock/';
const VENDOR_FILES: Readonly<Record<string, string>> = {
  '5.2.0': 'Adventurer5MPro-5.2.0-2.2.3-20261110.tgz',
  '5.1.9': 'Adventurer5MPro-5.1.9-2.2.3-20260911.tgz',
};

const sha256 = (data: Uint8Array): string => new Bun.CryptoHasher('sha256').update(data).digest('hex');

/** The download sources of a known OTA, none for any other file. */
export function otaSources(hash: string): DiskRecipe['ota']['sources'] {
  const version = Object.keys(geo.KNOWN_OTA_SHA256).find((v) => geo.KNOWN_OTA_SHA256[v] === hash);
  if (version === undefined) return [];
  return [
    { id: 'flashforge', label: 'FlashForge download server', url: `${VENDOR_URL}${VENDOR_FILES[version]}`, kind: 'vendor' },
    { id: 'archive', label: 'Firmware archive on GitHub', url: `${ARCHIVE_URL}Adventurer5MPro-${version}.tgz`, kind: 'archive' },
  ];
}

const FLASHFORGE_PATTERNS = [
  'firmwareexe', 'ffstartup', 'flashforge', 'bootlogo', 'mcu.img', 'nationscommand', 'iapcommand', 'cube-pla-test.gx', 'auto_run.sh',
  'create-rsa.sh', 'wifi_reconnect',
];
const NETEASE_PATTERNS = ['nim.tar', 'libnim', 'netease', 'yunxin', 'opt/nim/'];

// Classes that may be published.
const OPEN_SOURCE = 'open-source';
const GENERATED = 'generated';
const METADATA = 'fs-metadata';
const PUBLISHABLE: ReadonlySet<string> = new Set([OPEN_SOURCE, GENERATED, METADATA]);

/** base.pack would hold bytes nobody showed to be publishable. */
export class NotPublishable extends Error {}

/** Evidence that files matching a path glob are open source. */
export interface ManifestEntry { path: string; component: string; version: string; licence: string; source: string; /** Empty if not given. */ sha256: string }

/** What a range of disk bytes belongs to. */
interface Owner {
  label: string;
  /** Class, if already known. */
  kind?: string;
  file?: FileMap;
  partition?: string;
  otaOff?: number;
  /** Of an owner without a file. */
  component?: string;
  baseBytes: number;
}

/**
 * Reads a tab-separated manifest with a header line; '#' starts a comment.
 *
 * Columns: path, component, version, licence, source, and optionally sha256.
 * path is relative to the root of the rootfs and may be a glob.
 */
export function loadManifest(path: string): ManifestEntry[] {
  const [head = '', ...lines] = readFileSync(path, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
  const columns = head.split('\t');
  const missing = MANIFEST_COLUMNS.filter((c) => !columns.includes(c)).sort(byText);
  if (missing.length) throw new Error(`${path}: missing columns ${missing.join(', ')}`);
  return lines.map((line) => {
    const cells = line.split('\t');
    const cell = (column: string): string => cells[columns.indexOf(column)]?.trim() ?? '';
    const entry = { path: normRel(cell('path')), component: cell('component'), version: cell('version'), licence: cell('licence'), source: cell('source'), sha256: cell('sha256') };
    if (!cell('path') || !entry.component || !entry.licence || !entry.source) throw new Error(`${path}: incomplete entry for ${cell('path') || '(no path)'}`);
    if (!/^https?:\/\//.test(entry.source)) throw new Error(`${path}: ${cell('path')}: source is not a URL`);
    if (!/[^*?/]/.test(entry.path)) throw new Error(`${path}: a glob that matches everything is not evidence`);
    return entry;
  });
}

/** Decides the class of a rootfs file. Vendor names win over the manifest. */
export class Classifier {
  readonly exact = new Map<string, ManifestEntry>();
  private readonly globs: { pattern: RegExp; entry: ManifestEntry }[] = [];

  constructor(manifest: readonly ManifestEntry[]) {
    for (const entry of manifest) {
      if (isGlob(entry.path)) this.globs.push({ pattern: globPattern(entry.path), entry });
      else this.exact.set(entry.path, entry);
    }
  }

  /** Origin and class for a path relative to the rootfs. */
  classify(relPath: string, content?: Uint8Array): { origin: string; kind: string } {
    const path = normRel(relPath);
    const lower = path.toLowerCase();
    if (NETEASE_PATTERNS.some((p) => lower.includes(p))) return { origin: 'NetEase', kind: 'NetEase' };
    if (FLASHFORGE_PATTERNS.some((p) => lower.includes(p)) || lower.startsWith('opt/program/')) return { origin: 'FlashForge', kind: 'FlashForge' };
    if (content && GENERATED_FILES.get(path)?.equals(content)) return { origin: 'ad5m-emulator', kind: GENERATED };
    const entry = this.exact.get(path) ?? this.globs.find((g) => g.pattern.test(path))?.entry;
    if (!entry) return { origin: 'unknown', kind: 'unknown' };
    if (entry.sha256 && (!content || sha256(content) !== entry.sha256.toLowerCase())) return { origin: `${entry.component} (sha256 differs from manifest)`, kind: 'unknown' };
    return { origin: entry.component, kind: OPEN_SOURCE };
  }
}

/** Offset and size of every file in nested plain tars. */
function* otaFiles(ota: Buffer, base: number, size: number): Generator<{ off: number; size: number }> {
  for (const m of readTar(ota.subarray(base, base + size))) {
    if (m.kind !== 'file' || !m.size) continue;
    const off = base + m.offset;
    yield { off, size: m.size };
    // The .tar.xz members of an OTA are plain tars despite their name.
    if (/\.tar(\.xz)?$/i.test(m.name) && ota.toString('latin1', off + 257, off + 262) === 'ustar') yield* otaFiles(ota, off, m.size);
  }
}

interface OtaIndex {
  /** By size and hash. */
  files: Map<string, number>;
  sizes: Set<number>;
  /** Full 4 KiB blocks only, by hash. */
  blocks: Map<string, number>;
}

function indexOta(ota: Buffer): OtaIndex {
  const index: OtaIndex = { files: new Map(), sizes: new Set(), blocks: new Map() };
  for (const { off, size } of otaFiles(ota, 0, ota.length)) {
    const data = ota.subarray(off, off + size);
    const key = `${size}:${sha256(data)}`;
    if (!index.files.has(key)) index.files.set(key, off);
    index.sizes.add(size);
    for (let pos = 0; pos + BLOCK_SIZE <= size; pos += BLOCK_SIZE) {
      const block = data.subarray(pos, pos + BLOCK_SIZE);
      // Not one of a single value.
      if (block.subarray(1).equals(block.subarray(0, -1))) continue;
      const hash = sha256(block);
      if (!index.blocks.has(hash)) index.blocks.set(hash, off + pos);
    }
  }
  return index;
}

/** Disk bytes with one owner. */
interface Segment { start: number; end: number; owner: Owner; fileOff: number }

/** Splits the whole disk into segments with one owner each, in disk order. */
function segmentDisk(fd: number, diskSize: number): Segment[] {
  const segments: Segment[] = [];
  const fill = (start: number, end: number, label: string): void => {
    if (start < end) segments.push({ start, end, owner: { label, baseBytes: 0 }, fileOff: 0 });
  };
  let pos = 0;
  for (const { name, start, end } of readGpt(fd, diskSize)) {
    if (start < pos || end > diskSize) throw new Error(`Partition ${name} overlaps or leaves the disk`);
    fill(pos, start, '(outside partitions)');
    const fs = mapPartition(fd, start, end);
    const owned: Segment[] = [];
    if (fs) {
      const meta: Owner = { label: `${name}: filesystem metadata`, kind: METADATA, baseBytes: 0 };
      for (const { off, length } of fs.metadata) owned.push({ start: off, end: off + length, owner: meta, fileOff: 0 });
      for (const file of fs.files) {
        const owner: Owner = { label: `${name}:/${file.paths[0] ?? '(no name)'}`, file, partition: name, baseBytes: 0 };
        for (const { fileOff, diskOff, length } of file.runs) owned.push({ start: diskOff, end: diskOff + length, owner, fileOff });
      }
    }
    let cursor = start;
    for (const seg of owned.sort((a, b) => a.start - b.start)) {
      if (seg.start < cursor || seg.end > end) throw new Error(`${seg.owner.label}: blocks overlap or leave partition ${name}`);
      fill(cursor, seg.start, `${name}: (unallocated)`);
      segments.push(seg);
      cursor = seg.end;
    }
    fill(cursor, end, `${name}: (unallocated)`);
    pos = end;
  }
  fill(pos, diskSize, '(outside partitions)');
  return segments;
}

interface Piece { off: number; data: Buffer }

function gptRanges(): Piece[] {
  const primary = geo.buildPrimaryGpt();
  return [
    { off: 0, data: primary },
    { off: geo.LBA_LOGICAL_OFFSET * SECTOR, data: primary },
    { off: geo.LBA_BACKUP_GPT_ENTRIES * SECTOR, data: geo.buildBackupGpt() },
  ];
}

/** Bytes outside the filesystems that build-disk writes. */
function generatedRanges(): Piece[] {
  const env = ([['env', 1], ['env-redund', 0]] as const).map(([name, flag]) => {
    const { offset, size } = geo.placeOf(name);
    return { off: offset, data: geo.buildUbootEnv(geo.DEFAULT_UBOOT_ENV, flag, size) };
  });
  return [...gptRanges(), ...env];
}

/**
 * The entries of a boot area that a manifest shows to be open source.
 *
 * The manifest path is boot-area/NAME. Only a row with the SHA-256 of the
 * entry counts, never a glob.
 */
export function bootAreaRanges(area: string, classifier: Classifier): (Piece & { component: string })[] {
  return loadBootArea(area).flatMap(({ sector, data, name }) => {
    const entry = classifier.exact.get(`${BOOT_AREA_PREFIX}${name}`);
    if (!entry?.sha256 || classifier.classify(entry.path, data).kind !== OPEN_SOURCE) return [];
    return [{ off: sector * SECTOR, data, component: entry.component }];
  });
}

/** Whether `data`, at disk offset `off`, is exactly what `ranges` put there. */
function isGenerated(off: number, data: Buffer, ranges: readonly Piece[]): boolean {
  const want = Buffer.alloc(data.length);
  for (const r of ranges) {
    const [lo, hi] = [Math.max(off, r.off), Math.min(off + data.length, r.off + r.data.length)];
    if (lo < hi) r.data.copy(want, lo - off, lo - r.off, hi - r.off);
  }
  return want.equals(data);
}

/**
 * The extents, and the owners that need bytes in base.pack.
 *
 * `bootArea` holds the boot area entries that may be published. The offset of
 * a base extent is its disk offset; writePack replaces it.
 */
function planExtents(fd: number, diskSize: number, ota: Buffer, bootArea: readonly (Piece & { component: string })[]): { extents: RecipeExtent[]; owners: Owner[] } {
  const index = indexOta(ota);
  const generatedOwner: Owner = { label: 'partition tables and U-Boot environment', kind: GENERATED, baseBytes: 0 };
  const known: { ranges: Piece[]; owner: Owner }[] = [
    { ranges: generatedRanges(), owner: generatedOwner },
    { ranges: gptRanges(), owner: generatedOwner },
    ...bootArea.map((part) => ({
      ranges: [...gptRanges(), part],
      owner: { label: `boot area: ${part.component}`, kind: OPEN_SOURCE, component: part.component, baseBytes: 0 },
    })),
  ];
  const segments = segmentDisk(fd, diskSize);
  const owners = new Set([...segments.map((s) => s.owner), ...known.map((k) => k.owner)]);
  for (const owner of owners) {
    if (!owner.file || !index.sizes.has(owner.file.size)) continue;
    const off = index.files.get(`${owner.file.size}:${sha256(readFile(fd, owner.file))}`);
    if (off !== undefined) owner.otaOff = off;
  }

  const extents: RecipeExtent[] = [];
  const add = (off: number, length: number, src: RecipeExtent['src'], srcOff = 0): void => {
    if (length === 0) return;
    const last = extents.at(-1);
    if (last?.src === src && (src === 'zero' || last.off + last.count * SECTOR === srcOff)) last.count += Math.floor(length / SECTOR);
    else extents.push({ start: Math.floor(off / SECTOR), count: Math.floor(length / SECTOR), src, off: srcOff });
  };

  const place = (off: number, block: Buffer, seg: Segment): void => {
    const length = block.length;
    if (block.equals(ZERO_BLOCK.subarray(0, length))) return add(off, length, 'zero');
    let { owner } = seg;
    if (owner.file && owner.otaOff !== undefined) {
      const fileOff = seg.fileOff + off - seg.start;
      const used = Math.min(length, Math.ceil(Math.max(0, owner.file.size - fileOff) / SECTOR) * SECTOR);
      const srcOff = owner.otaOff + fileOff;
      if (used && ota.subarray(srcOff, srcOff + used).equals(block.subarray(0, used)) && !block.subarray(used).some(Boolean)) {
        add(off, used, 'ota', srcOff);
        add(off + used, length - used, 'zero');
        return;
      }
    }
    if (length === BLOCK_SIZE) {
      const hit = index.blocks.get(sha256(block));
      if (hit !== undefined && ota.subarray(hit, hit + BLOCK_SIZE).equals(block)) return add(off, length, 'ota', hit);
    }
    if (!owner.file && !owner.kind) owner = known.find((k) => isGenerated(off, block, k.ranges))?.owner ?? owner;
    owner.baseBytes += length;
    add(off, length, 'base', off);
  };

  for (const seg of segments) {
    let pos = seg.start;
    for (const [from, to] of dataRanges(fd, seg.start, seg.end)) {
      // Blocks count from the start of the segment, not of the disk.
      const lo = Math.max(pos, seg.start + Math.floor((from - seg.start) / BLOCK_SIZE) * BLOCK_SIZE);
      const hi = Math.min(seg.end, seg.start + Math.ceil((to - seg.start) / BLOCK_SIZE) * BLOCK_SIZE);
      add(pos, lo - pos, 'zero');
      pos = lo;
      while (pos < hi) {
        const data = pread(fd, pos, Math.min(256 * BLOCK_SIZE, hi - pos));
        for (let i = 0; i < data.length; i += BLOCK_SIZE) place(pos + i, data.subarray(i, i + BLOCK_SIZE), seg);
        pos += data.length;
      }
    }
    add(pos, seg.end - pos, 'zero');
  }
  return { extents, owners: [...owners].filter((o) => o.baseBytes) };
}

// Where partitions other than the rootfs appear in manifest paths.
const MOUNTS: Readonly<Record<string, string>> = { rootfs: '', UDISK: 'data/', 'boot-resource': 'boot-resource/' };

interface Row { kind: string; origin: string; label: string; size: number }

/** The class of every owner, largest first. */
function classifyOwners(fd: number, owners: readonly Owner[], classifier: Classifier): Row[] {
  return owners.map((owner): Row => {
    const row = { label: owner.label, size: owner.baseBytes };
    if (!owner.file) return { ...row, kind: owner.kind ?? 'unknown', origin: owner.kind ? (owner.component ?? 'ad5m-emulator') : 'unknown' };
    const content = readFile(fd, owner.file);
    const prefix = MOUNTS[owner.partition!] ?? `${owner.partition}/`;
    // Every hard link needs evidence; report one that has none.
    const results = owner.file.paths.map((p) => classifier.classify(prefix + p, content));
    return { ...row, ...(results.find((r) => !PUBLISHABLE.has(r.kind)) ?? results[0] ?? { origin: 'unknown', kind: 'unknown' }) };
  }).sort((a, b) => b.size - a.size || byText(a.label, b.label));
}

function refusalTable(rows: readonly Row[]): string {
  const blocked = rows.filter((r) => !PUBLISHABLE.has(r.kind));
  const total = blocked.reduce((sum, r) => sum + r.size, 0);
  const line = (size: string | number, kind: string, label: string): string => `${String(size).padStart(12)}  ${kind.padEnd(11)}  ${label}`;
  return [
    `REFUSED: ${blocked.length} files or areas would put ${total} bytes without publishing evidence into base.pack.`,
    'Use a licence-clean rootfs and its --manifest, or --allow-local for a recipe that must not be published.',
    line('bytes', 'class', 'path'),
    ...blocked.map((r) => line(r.size, r.kind, r.label)),
  ].join('\n');
}

/** Writes the base extents as concatenated gzip members of chunkBytes each. */
function writePack(fd: number, planned: readonly RecipeExtent[], path: string, chunkBytes: number): { extents: RecipeExtent[]; chunks: BaseChunkMeta[]; size: number } {
  const chunks: BaseChunkMeta[] = [];
  const buffer = Buffer.allocUnsafe(chunkBytes);
  let [filled, cursor, off] = [0, 0, 0];
  const pack = openSync(path, 'w');
  try {
    const flush = (): void => {
      const raw = buffer.subarray(0, filled);
      const comp = gzipSync(raw, { level: 6 });
      writeAll(pack, comp);
      chunks.push({ id: chunks.length, off, comp_len: comp.length, raw_len: raw.length, raw_sha256: sha256(raw), comp_sha256: sha256(comp) });
      off += comp.length;
      filled = 0;
    };
    const extents = planned.map((e): RecipeExtent => {
      if (e.src !== 'base') return e;
      const [start, end] = [e.off, e.off + e.count * SECTOR];
      for (let pos = start; pos < end; ) {
        const take = Math.min(chunkBytes - filled, end - pos);
        pread(fd, pos, take).copy(buffer, filled);
        filled += take;
        pos += take;
        if (filled === chunkBytes) flush();
      }
      cursor += end - start;
      return { ...e, off: cursor - (end - start) };
    });
    if (filled) flush();
    return { extents, chunks, size: off };
  } finally {
    closeSync(pack);
  }
}

export interface RecipeOptions {
  disk: string;
  ota: string;
  outDir: string;
  chunkBytes?: number;
  allowLocal?: boolean;
  manifests?: readonly string[];
  bootArea?: string;
}

/** Writes recipe.json and base.pack, or throws NotPublishable and writes neither. */
export function makeRecipe({ disk, ota: otaPath, outDir, chunkBytes = DEFAULT_CHUNK_BYTES, allowLocal = false, manifests = [DEFAULT_MANIFEST, BOOT_AREA_MANIFEST], bootArea }: RecipeOptions) {
  const diskSize = statSync(disk).size;
  if (diskSize % SECTOR) throw new Error(`Disk size ${diskSize} is not a multiple of ${SECTOR}`);
  if (chunkBytes % SECTOR) throw new Error(`Chunk size ${chunkBytes} is not a multiple of ${SECTOR}`);
  const classifier = new Classifier(manifests.flatMap(loadManifest));
  const area = bootArea ? bootAreaRanges(bootArea, classifier) : [];

  mkdirSync(outDir, { recursive: true });
  const [recipePath, packPath] = [join(outDir, 'recipe.json'), join(outDir, 'base.pack')];
  // A refused run must not leave an older result that looks like its output.
  rmSync(recipePath, { force: true });
  rmSync(packPath, { force: true });

  const ota = readFileSync(otaPath);
  const otaHash = sha256(ota);
  const fd = openSync(disk, 'r');
  try {
    const plan = planExtents(fd, diskSize, ota, area);
    const rows = classifyOwners(fd, plan.owners, classifier);
    if (!allowLocal && rows.some((r) => !PUBLISHABLE.has(r.kind))) throw new NotPublishable(refusalTable(rows));
    const { extents, chunks, size } = writePack(fd, plan.extents, packPath, chunkBytes);
    const { lacks, readsSticks, seed } = inspect(fd, diskSize);

    const sectors = { zero: 0, base: 0, ota: 0 };
    for (const e of extents) sectors[e.src] += e.count;
    const classes: Record<string, number> = {};
    const components: Record<string, number> = {};
    for (const { kind, origin, size: bytes } of rows) {
      classes[kind] = (classes[kind] ?? 0) + bytes;
      const name = kind === OPEN_SOURCE ? origin : kind;
      components[name] = (components[name] ?? 0) + bytes;
    }
    const recipe: DiskRecipe = {
      version: 2,
      sector_size: SECTOR,
      disk_size: diskSize,
      local_only: allowLocal,
      // Left out if false, as in every recipe before they existed.
      ...(lacks.length ? {} : { add_ons: true }),
      ...(readsSticks ? { forge_x_usb: true } : {}),
      ...(seed === null ? {} : { seed }),
      ota: {
        size: ota.length,
        sha256: otaHash,
        chunk_bytes: OTA_HASH_CHUNK_BYTES,
        chunks: Array.from({ length: Math.ceil(ota.length / OTA_HASH_CHUNK_BYTES) }, (_, i) => sha256(ota.subarray(i * OTA_HASH_CHUNK_BYTES, (i + 1) * OTA_HASH_CHUNK_BYTES))),
        sources: otaSources(otaHash),
      },
      base: { compression: 'gzip', chunk_bytes: chunkBytes, pack_size: size, chunks },
      extents,
    };
    writeFileSync(recipePath, `${JSON.stringify(recipe)}\n`);
    return {
      disk_size: diskSize,
      local_only: allowLocal,
      add_ons_need: lacks,
      forge_x_usb: readsSticks,
      seed,
      extent_count: extents.length,
      sectors,
      base_pack_size: size,
      base_bytes_by_class: classes,
      base_bytes_by_component: Object.fromEntries(Object.entries(components).sort(([a], [b]) => byText(a, b))),
    };
  } finally {
    closeSync(fd);
  }
}

const USAGE = `Usage: bun tools/image/make-recipe.ts --disk IMG --ota FILE --out-dir DIR [options]

  --disk IMG          input, a raw disk image
  --ota FILE          official OTA .tgz
  --out-dir DIR       gets recipe.json and base.pack
  --chunk-kib N       chunk size of the pack: 256, 512 (default) or 1024
  --manifest FILE     open-source manifest of the rootfs, in addition to open-source.tsv and boot-area.tsv (repeatable)
  --boot-area DIR     boot area of the disk; only entries with the sha256 in boot-area.tsv, or in a --manifest, may be published
  --allow-local       pack unproven files too (marks local_only)`;

function main(args: string[]): number {
  const o = options(args, {
    disk: { type: 'string' }, ota: { type: 'string' }, 'out-dir': { type: 'string' }, 'chunk-kib': { type: 'string', default: '512' },
    manifest: { type: 'string', multiple: true, default: [] }, 'boot-area': { type: 'string' }, 'allow-local': { type: 'boolean' },
  }, ['disk', 'ota', 'out-dir']);
  if (!['256', '512', '1024'].includes(o['chunk-kib'])) throw new UsageError('--chunk-kib is 256, 512 or 1024');
  try {
    const summary = makeRecipe({
      disk: o.disk!, ota: o.ota!, outDir: o['out-dir']!, chunkBytes: Number(o['chunk-kib']) * 1024, allowLocal: o['allow-local'] ?? false,
      manifests: [DEFAULT_MANIFEST, BOOT_AREA_MANIFEST, ...o.manifest], ...(o['boot-area'] ? { bootArea: o['boot-area'] } : {}),
    });
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  } catch (e) {
    if (!(e instanceof NotPublishable)) throw e;
    console.error(e.message);
    return 1;
  }
}

if (import.meta.main) await run(USAGE, main);
