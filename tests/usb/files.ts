// Sticks, and the files of a disk image, made and read with mtools, dosfstools
// and sfdisk (Debian: fdisk, else util-linux).
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync, mkdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { placeOf } from '../../tools/image/geometry.ts';

/** Runs a program to its end and returns what it printed. Throws if it fails. */
export function tool(command: string[], input?: string | Uint8Array, seconds = 120): Buffer {
  const { exitCode, signalCode, stdout, stderr } = Bun.spawnSync(command, {
    stdin: input === undefined ? 'ignore' : Buffer.from(input), stdout: 'pipe', stderr: 'pipe', timeout: seconds * 1000,
  });
  if (exitCode !== 0) throw new Error(`${command[0]} ended with ${exitCode ?? signalCode}: ${stderr.toString().trim()}`);
  return stdout;
}

/** The full path of a directory that must not be there yet. */
export function newDirectory(path: string): string {
  const full = resolve(path);
  mkdirSync(dirname(full), { recursive: true });
  mkdirSync(full);
  return full;
}

/** A partition table with one partition from 1 MiB on; `type` as sfdisk takes it. */
export function partitioned(path: string, mib: number, type: string): void {
  rmSync(path, { force: true });
  writeFileSync(path, '');
  truncateSync(path, mib * 2 ** 20);
  tool(['sfdisk', '-q', path], `2048,,${type}\n`);
}

/** A stick with one FAT32 partition. `files`: content, or the path of a file here. */
export function makeStick(path: string, mib: number, files: Record<string, Uint8Array | string>): void {
  partitioned(path, mib, 'c');
  tool(['mkfs.fat', '-F', '32', '--offset', '2048', path, String((mib - 1) * 1024)]);
  for (const [name, content] of Object.entries(files)) {
    if (typeof content === 'string') tool(['mcopy', '-i', `${path}@@1M`, content, `::${name}`]);
    else tool(['mcopy', '-i', `${path}@@1M`, '-', `::${name}`], content);
  }
}

export const readStick = (path: string, name: string): Buffer => tool(['mtype', '-i', `${path}@@1M`, `::${name}`]);

/** Puts these files of the first partition of an eMMC image into `dir`, once. */
export function fromImage(image: string, dir: string, ...names: string[]): string[] {
  return names.map((name) => {
    const out = join(dir, name);
    if (!existsSync(out)) tool(['mcopy', '-n', '-i', `${image}@@${placeOf('boot-resource').offset}`, `::${name}`, out]);
    return out;
  });
}
