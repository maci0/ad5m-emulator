// Boots a visitor's own eMMC image, raw or as .gz, from a local file.
//
// The result reads like the assembled disk (DiskResolver) and also gives the
// Blob that the VM disk worker takes. There is no write path: QEMU's ad5m-chunk
// driver keeps written chunks in memory, so the file never changes. Nothing
// here uses the network or logs, and errors carry no content or file name.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DiskResolver } from "./resolver";

const SECTOR = 512;
/** Size of the emulated card. */
export const MAX_DISK = 8 * 1024 ** 3;
/** Holds the MBR, the GPT header and 128 entries of 128 bytes. */
const HEAD_SIZE = 34 * SECTOR;
const WRITE_SIZE = 4 << 20;
const DIRECTORY = "own-image";

/** docs/board-notes/partition-map.md of ad5m-decomp. */
export const PARTITION_NAMES = ["boot-resource", "env", "env-redund", "boot", "dsp0", "rootfs", "UDISK"] as const;

export type LocalImageErrorCode = "not-an-image" | "wrong-partitions" | "too-short" | "damaged" | "joined-streams" | "no-space" | "unsupported" | "unreadable";

/** The message is meant for the visitor. */
export class LocalImageError extends Error {
  override readonly name = "LocalImageError";
  constructor(readonly code: LocalImageErrorCode, message: string) {
    super(message);
  }
}

export interface LocalImage extends DiskResolver {
  /** For the VM: `{ kind: 'blob', blob }`. May end before `size`; the rest reads as zeros. */
  readonly blob: Blob;
  /** Deletes the unpacked copy of a .gz. The image cannot be read after it. */
  close(): Promise<void>;
}

/** The parts of navigator.storage and navigator.locks in use. */
export interface LocalStorageAccess {
  storage: Pick<StorageManager, "estimate" | "getDirectory">;
  locks: Pick<LockManager, "request">;
}

export interface OpenOptions {
  /** Only called for .gz: bytes of the file read so far, and its size. */
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
  /** Default: navigator. */
  access?: LocalStorageAccess;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  return ~c >>> 0;
}

const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`;

function startsWith(d: Uint8Array, offset: number, bytes: readonly number[]): boolean {
  return bytes.every((b, i) => d[offset + i] === b);
}

const isGzip = (d: Uint8Array): boolean => startsWith(d, 0, [0x1f, 0x8b, 8]);

/** Why a file without a GPT was probably chosen by mistake. */
function describeOther(d: Uint8Array): string {
  const packed = [[0x50, 0x4b, 3, 4], [0xfd, 0x37, 0x7a, 0x58, 0x5a], [0x28, 0xb5, 0x2f, 0xfd], [0x42, 0x5a, 0x68], [0x37, 0x7a, 0xbc, 0xaf]];
  if (packed.some((magic) => startsWith(d, 0, magic))) {
    return "This is a compressed file of a kind that is not supported here. Unpack it, or use .gz.";
  }
  if (startsWith(d, 257, [0x75, 0x73, 0x74, 0x61, 0x72])) {
    return "This is an archive, for example a firmware update, not an image of the whole eMMC.";
  }
  if (startsWith(d, 1080, [0x53, 0xef])) return "This is an image of one partition. The whole eMMC is needed.";
  return "No partition table (GPT) was found at the start. An image of the whole eMMC is needed.";
}

interface Layout {
  /** Size of the eMMC the image was taken from. */
  diskSize: number;
  /** End of the last partition. */
  usedSize: number;
}

/** Checks the primary GPT (UEFI 2.10, 5.3) in the first HEAD_SIZE bytes. */
export function checkPartitionTable(head: Uint8Array): Layout {
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const isGpt = head.length >= 3 * SECTOR && startsWith(head, SECTOR, [0x45, 0x46, 0x49, 0x20, 0x50, 0x41, 0x52, 0x54]);
  if (!isGpt) throw new LocalImageError("not-an-image", describeOther(head));
  const damaged = () => new LocalImageError("damaged", "The partition table is damaged: its checksum or one of its values is wrong.");

  const headerSize = v.getUint32(SECTOR + 12, true);
  if (headerSize < 92 || headerSize > SECTOR) throw damaged();
  const header = head.slice(SECTOR, SECTOR + headerSize);
  header.fill(0, 16, 20);
  if (crc32(header) !== v.getUint32(SECTOR + 16, true)) throw damaged();

  const entriesAt = Number(v.getBigUint64(SECTOR + 72, true)) * SECTOR;
  const count = v.getUint32(SECTOR + 80, true);
  const entrySize = v.getUint32(SECTOR + 84, true);
  const entriesEnd = entriesAt + count * entrySize;
  if (v.getBigUint64(SECTOR + 24, true) !== 1n || entrySize !== 128 || entriesAt < 2 * SECTOR || entriesEnd > head.length) throw damaged();
  if (crc32(head.subarray(entriesAt, entriesEnd)) !== v.getUint32(SECTOR + 88, true)) throw damaged();

  const diskSize = (Number(v.getBigUint64(SECTOR + 32, true)) + 1) * SECTOR;
  if (diskSize > MAX_DISK) {
    throw new LocalImageError("wrong-partitions", `The image comes from a disk of ${gb(diskSize)}. The printer's eMMC has at most ${gb(MAX_DISK)}.`);
  }
  let usedSize = entriesEnd;
  const names: string[] = [];
  for (let at = entriesAt; at < entriesEnd; at += entrySize) {
    if (head.subarray(at, at + 16).every((b) => b === 0)) continue; // unused entry
    const first = Number(v.getBigUint64(at + 32, true)) * SECTOR;
    const end = (Number(v.getBigUint64(at + 40, true)) + 1) * SECTOR;
    if (first < usedSize || end <= first || end > diskSize) throw damaged();
    usedSize = end;
    names.push(new TextDecoder("utf-16le").decode(head.subarray(at + 56, at + 128)).replace(/\0.*$/s, ""));
  }
  if (names.length !== PARTITION_NAMES.length || PARTITION_NAMES.some((n, i) => names[i] !== n)) {
    throw new LocalImageError(
      "wrong-partitions",
      `This is not an Adventurer 5M image. Its partitions should be ${PARTITION_NAMES.join(", ")}, in this order.`,
    );
  }
  return { diskSize, usedSize };
}

function requireLength(size: number, { usedSize }: Layout): void {
  if (size >= usedSize) return;
  throw new LocalImageError("too-short", `The image is incomplete: it has ${size.toLocaleString("en")} bytes, and its last partition ends at ${usedSize.toLocaleString("en")}.`);
}

async function readBlob(blob: Blob, start: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return new Uint8Array(await blob.slice(start, end).arrayBuffer());
  } catch {
    throw new LocalImageError("unreadable", "The file can no longer be read. It was moved or changed after it was chosen. Choose it again.");
  }
}

function toDisk(source: Blob, { diskSize }: Layout, close: () => Promise<void>): LocalImage {
  const blob = source.size > diskSize ? source.slice(0, diskSize) : source;
  return {
    blob,
    size: diskSize,
    close,
    async read(offset, length) {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > diskSize) {
        throw new RangeError(`Read of ${length} bytes at ${offset} is outside the disk`);
      }
      const end = Math.min(offset + length, blob.size);
      const data = end > offset ? await readBlob(blob, offset, end) : new Uint8Array(0);
      if (data.length === length) return data;
      const padded = new Uint8Array(length);
      padded.set(data);
      return padded;
    },
  };
}

/** Uncompressed size: the .gz trailer gives it modulo 4 GiB (RFC 1952). */
async function unpackedSize(file: Blob, { usedSize, diskSize }: Layout): Promise<number> {
  const tail = await readBlob(file, file.size - 4, file.size);
  const low = new DataView(tail.buffer).getUint32(0, true);
  const size = Math.floor(usedSize / 2 ** 32) * 2 ** 32 + low;
  const guess = size < usedSize ? size + 2 ** 32 : size;
  return guess <= diskSize ? guess : diskSize;
}

function isZero(d: Uint8Array<ArrayBuffer>): boolean {
  const words = new Uint32Array(d.buffer, 0, d.length >> 2);
  for (let i = 0; i < words.length; i++) if (words[i] !== 0) return false;
  return d.subarray(words.length * 4).every((b) => b === 0);
}

const joinedStreams = (): LocalImageError =>
  new LocalImageError(
    "joined-streams",
    "This .gz file is made of several compressed files joined together, which browsers cannot unpack. " +
      "Unpack it yourself and choose the raw image, or compress the image again in one piece.",
  );

/** True if a gzip stream starts at `at`. Its first 64 KiB must decode to something. */
async function startsStream(file: Blob, at: number): Promise<boolean> {
  const reader = file.slice(at, at + 65536).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  try {
    return !(await reader.read()).done;
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Why unpacking stopped after `fed` bytes. Browsers refuse any byte after the
 * first gzip stream with the same TypeError (Chromium 161, Firefox 162), so
 * look for the start of a second stream just before that point.
 */
async function explainBroken(file: Blob, fed: number): Promise<LocalImageError> {
  const start = Math.max(0, fed - (16 << 20));
  const d = await readBlob(file, start, Math.min(file.size, fed + 16));
  // The bgzip header names its block size in an extra field "BC".
  if (start === 0 && ((d[3] ?? 0) & 4) !== 0 && startsWith(d, 12, [0x42, 0x43])) return joinedStreams();
  for (let i = d.indexOf(0x1f, start === 0 ? 1 : 0); i >= 0; i = d.indexOf(0x1f, i + 1)) {
    if (startsWith(d, i, [0x1f, 0x8b, 8]) && ((d[i + 3] ?? 0xff) & 0xe0) === 0 && (await startsStream(file, start + i))) return joinedStreams();
  }
  return new LocalImageError("damaged", "The .gz file is damaged or incomplete, or it was changed while it was read.");
}

/** Yields the unpacked bytes. `onRead` gets the bytes of the file read so far. */
async function* gunzip(file: Blob, signal?: AbortSignal, onRead?: (done: number) => void): AsyncGenerator<Uint8Array> {
  let fed = 0;
  const counted = file.stream().pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        fed += chunk.length;
        onRead?.(fed);
        controller.enqueue(chunk);
      },
    }),
  );
  const reader = counted.pipeThrough(new DecompressionStream("gzip")).getReader();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const next = await reader.read().catch(async () => {
        throw await explainBroken(file, fed);
      });
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function noSpace(needed: number, free: string): LocalImageError {
  return new LocalImageError(
    "no-space",
    `Unpacking needs ${gb(needed)} of browser storage, ${free}. ` +
      "Free some space, or unpack the file yourself and choose the raw image, which needs none.",
  );
}

/** Keeps `name` locked until the returned function is called. Null if taken. */
function hold(locks: LocalStorageAccess["locks"], name: string): Promise<(() => void) | null> {
  return new Promise((resolve, reject) => {
    locks.request(name, { ifAvailable: true }, (lock) => {
      if (!lock) return resolve(null);
      return new Promise<void>((release) => resolve(() => release()));
    }).catch(reject);
  });
}

/** Deletes copies that a closed or crashed page left. Copies in use are locked. */
export async function removeStaleCopies({ storage, locks }: LocalStorageAccess = navigator): Promise<void> {
  const root = await storage.getDirectory();
  const dir = await root.getDirectoryHandle(DIRECTORY, { create: true });
  const names: string[] = [];
  for await (const name of dir.keys()) names.push(name);
  for (const name of names) {
    const release = await hold(locks, `${DIRECTORY}/${name}`);
    if (!release) continue;
    await dir.removeEntry(name).finally(release);
  }
}

const cannotUnpack = (): LocalImageError =>
  new LocalImageError(
    "unsupported",
    "This browser cannot unpack the file here. Private windows often do not allow it. Unpack it yourself and choose the raw image.",
  );

export interface UnpackPlan {
  /** Browser storage that unpacking takes, in bytes. */
  needed: number;
  /** Storage free for this site, if the browser tells. */
  free: number | undefined;
}

interface CheckedPlan extends UnpackPlan {
  layout: Layout;
  dir: FileSystemDirectoryHandle;
}

/** Checks everything that can be checked before unpacking. */
async function plan(file: Blob, { access = navigator, signal }: OpenOptions): Promise<CheckedPlan> {
  if (typeof DecompressionStream === "undefined" || typeof access.storage?.getDirectory !== "function" || !access.locks) throw cannotUnpack();
  const head = new Uint8Array(HEAD_SIZE);
  let used = 0;
  for await (const chunk of gunzip(file, signal)) {
    const part = chunk.subarray(0, HEAD_SIZE - used);
    head.set(part, used);
    used += part.length;
    if (used === HEAD_SIZE) break;
  }
  const layout = checkPartitionTable(head.subarray(0, used));
  const needed = await unpackedSize(file, layout);
  let dir: FileSystemDirectoryHandle;
  try {
    await removeStaleCopies(access);
    dir = await (await access.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create: true });
  } catch {
    throw cannotUnpack();
  }
  const { quota, usage } = await access.storage.estimate();
  const free = quota === undefined ? undefined : Math.max(0, quota - (usage ?? 0));
  if (free !== undefined && free < needed) throw noSpace(needed, `but only ${gb(free)} are free for this site`);
  return { layout, needed, free, dir };
}

/**
 * What opening the file will take: null for a raw image, which needs no
 * storage. Throws like openLocalImage for a file it would refuse at once.
 */
export async function planLocalImage(file: Blob, options: OpenOptions = {}): Promise<UnpackPlan | null> {
  const head = await readBlob(file, 0, HEAD_SIZE);
  if (isGzip(head)) {
    const { needed, free } = await plan(file, options);
    return { needed, free };
  }
  requireLength(file.size, checkPartitionTable(head));
  return null;
}

async function unpack(file: Blob, options: OpenOptions): Promise<LocalImage> {
  const { onProgress, signal, access = navigator } = options;
  const { layout, needed, dir } = await plan(file, options);
  const name = crypto.randomUUID();
  const release = await hold(access.locks, `${DIRECTORY}/${name}`);
  let removed: Promise<void> | null = null;
  const remove = () =>
    (removed ??= dir
      .removeEntry(name)
      .catch((e: unknown) => {
        if ((e as DOMException).name !== "NotFoundError") throw e;
      })
      .finally(() => release?.()));
  try {
    const handle = await dir.getFileHandle(name, { create: true });
    if (typeof handle.createWritable !== "function") throw cannotUnpack();
    const out = await handle.createWritable();
    const buffer = new Uint8Array(WRITE_SIZE);
    let used = 0;
    let size = 0;
    const flush = async () => {
      if (size + used > layout.diskSize) {
        throw new LocalImageError("damaged", "The unpacked image is larger than the disk its partition table describes.");
      }
      // Most of an eMMC is empty; skipped ranges read as zeros.
      const data = buffer.subarray(0, used);
      if (!isZero(data)) await out.write({ type: "write", position: size, data });
      size += used;
      used = 0;
    };
    try {
      for await (let chunk of gunzip(file, signal, (done) => onProgress?.(done, file.size))) {
        while (chunk.length > 0) {
          const part = chunk.subarray(0, buffer.length - used);
          buffer.set(part, used);
          used += part.length;
          chunk = chunk.subarray(part.length);
          if (used === buffer.length) await flush();
        }
      }
      await flush();
      requireLength(size, layout);
      signal?.throwIfAborted();
      await out.truncate(size);
      await out.close();
    } catch (e) {
      await out.abort().catch(() => {});
      if ((e as DOMException).name === "QuotaExceededError") throw noSpace(needed, "and it ran out");
      throw e;
    }
    return toDisk(await handle.getFile(), layout, remove);
  } catch (e) {
    await remove();
    throw e;
  }
}

/**
 * Opens an image the visitor chose. Throws LocalImageError with a reason to
 * show, or the signal's reason if aborted.
 */
export async function openLocalImage(file: Blob, options: OpenOptions = {}): Promise<LocalImage> {
  const head = await readBlob(file, 0, HEAD_SIZE);
  if (isGzip(head)) return unpack(file, options);
  const layout = checkPartitionTable(head);
  requireLength(file.size, layout);
  return toDisk(file, layout, async () => {});
}
