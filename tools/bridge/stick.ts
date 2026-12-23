// The image of the USB stick: files and folders of the user, or a copy of an
// image of theirs. The printer writes to its stick, never to the originals.
// SPDX-License-Identifier: GPL-2.0-or-later

import { chmodSync, constants, copyFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { buildUsbStick, type StickFile } from '../../web/src/disk/usb-stick.ts';

const SECTOR = 512;

/** Throws with words for the user if no stick can be made from `paths`. */
export function checkStick(paths: readonly string[]): void {
  for (const path of paths) if (!existsSync(path)) throw new Error(`--usb: ${path} not found`);
  const image = paths.find(isImage);
  if (image === undefined) return;
  if (paths.length > 1) throw new Error('--usb takes one .img and nothing beside it, or files and folders');
  const { size } = statSync(image);
  if (size === 0 || size % SECTOR !== 0) throw new Error(`--usb: ${image} is not a raw image: its size is not a multiple of ${SECTOR} bytes`);
}

/** A folder may have any name. */
const isImage = (path: string): boolean => path.toLowerCase().endsWith('.img') && statSync(path).isFile();

function filesOf(path: string): StickFile[] {
  // Read now: Bun 1.5.0 counts a Bun.file() inside a Blob as empty.
  const file = (at: string, name: string): StickFile => ({ name, data: new Blob([readFileSync(at)]), modified: statSync(at).mtime });
  if (!statSync(path).isDirectory()) return [file(path, basename(path))];
  return readdirSync(path, { recursive: true, encoding: 'utf8' }).sort()
    .filter((name) => statSync(join(path, name), { throwIfNoEntry: false })?.isFile())
    .map((name) => file(join(path, name), name));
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
  const { blob, names } = buildUsbStick(paths.flatMap(filesOf));
  await writeImage(blob.stream(), out);
  return names.join(', ');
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
