// The image of the USB stick: files and folders of the user, or a copy of an
// image of theirs. The printer writes to its stick, never to the originals.
// SPDX-License-Identifier: GPL-2.0-or-later

import { accessSync, chmodSync, constants, copyFileSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { buildUsbStick, type StickFile } from '../../web/src/disk/usb-stick.ts';

const SECTOR = 512;
/** The files are read into memory; an image is copied. */
const MOST_BYTES = 2_000_000_000;
const NAMES_TOLD = 10;

interface Found { at: string; name: string; stat: Stats }

/**
 * Bytes of the stick that `paths` make. Throws with words for the user if no
 * stick can be made from them.
 */
export function checkStick(paths: readonly string[]): number {
  const found = paths.flatMap(filesAt);
  const image = found.find((f) => paths.includes(f.at) && isImage(f.at));
  if (image && paths.length > 1) throw new Error('--usb takes one .img and nothing beside it, or files and folders');
  if (found.length === 0) throw new Error(`--usb: no files in ${paths.join(', ')}`);
  for (const { at } of found) can(at, () => accessSync(at, constants.R_OK));
  const size = found.reduce((n, f) => n + f.stat.size, 0);
  if (image) {
    if (size === 0 || size % SECTOR !== 0) throw new Error(`--usb: ${image.at} is not a raw image: its size is not a multiple of ${SECTOR} bytes`);
  } else if (size > MOST_BYTES) throw new Error(`--usb takes files of up to ${MOST_BYTES / 1e9} GB together, and these have ${(size / 1e9).toFixed(1)} GB. A larger stick can be given as one raw image, .img`);
  return size;
}

/** A folder may have any name. */
const isImage = (path: string): boolean => path.toLowerCase().endsWith('.img') && statSync(path).isFile();

function can<T>(path: string, read: () => T): T {
  try {
    return read();
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    throw new Error(code === 'ENOENT' ? `--usb: ${path} not found` : `--usb: ${path} cannot be read: ${code}`);
  }
}

function filesAt(path: string): Found[] {
  const stat = can(path, () => statSync(path));
  if (stat.isDirectory()) return inFolder(path, '', []);
  if (!stat.isFile()) throw new Error(`--usb: ${path} is neither a file nor a folder`);
  return [{ at: path, name: basename(path), stat }];
}

/** Links are followed, but not into a folder that this one is in (`above`). */
function inFolder(path: string, name: string, above: readonly string[]): Found[] {
  const real = can(path, () => realpathSync(path));
  if (above.includes(real)) return [];
  return can(path, () => readdirSync(path)).sort().flatMap((entry) => {
    const at = join(path, entry);
    // A link to nothing is no file.
    const stat = can(at, () => statSync(at, { throwIfNoEntry: false }));
    if (stat?.isDirectory()) return inFolder(at, join(name, entry), [...above, real]);
    return stat?.isFile() ? [{ at, name: join(name, entry), stat }] : [];
  });
}

/** Writes the stick with `paths` to the raw image `out`. Returns what is on it, for the user. */
export async function makeStick(paths: readonly string[], out: string): Promise<string> {
  checkStick(paths);
  const image = paths.find(isImage);
  if (image !== undefined) {
    copyFileSync(image, out, constants.COPYFILE_FICLONE);
    chmodSync(out, 0o600);
    return `a copy of ${basename(image)}`;
  }
  // Read now: Bun 1.5.0 counts a Bun.file() inside a Blob as empty.
  const files = paths.flatMap(filesAt).map(({ at, name, stat }): StickFile => ({ name, data: new Blob([readFileSync(at)]), modified: stat.mtime }));
  const { blob, names } = buildUsbStick(files);
  await writeImage(blob.stream(), out);
  const more = names.length - NAMES_TOLD;
  return more > 1 ? `${names.slice(0, NAMES_TOLD).join(', ')} and ${more} more files` : names.join(', ');
}

/** At least `size` bytes long: what `data` leaves out is a hole. */
export async function writeImage(data: ReadableStream<Uint8Array>, out: string, size = 0): Promise<void> {
  const file = await open(out, 'w', 0o600);
  try {
    for await (const part of data) await file.writeFile(part);
    if ((await file.stat()).size < size) await file.truncate(size);
  } finally {
    await file.close();
  }
}
