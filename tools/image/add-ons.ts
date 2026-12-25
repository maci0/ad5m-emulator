// What the base system of a disk can do: take add-ons such as Forge-X, use a
// random seed. Read from the root file system of the disk itself. The list
// comes from installing Forge-X 1.4.2, see docs/running.md.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type FileMap, type FsMap, mapPartition, readFile, readGpt } from './fsmap.ts';

const GLIBC = /^lib\/libc-(\d+)\.(\d+)\.so$/;
const GLIBC_MIN = [2, 25] as const;
const START_SCRIPT = 'opt/klipper/start.sh';
// Of tools/rootfs. The sector where it looks for the seed is in a line of its own.
const SEED_SCRIPT = 'etc/init.d/S00seed';
const SEED_SECTOR = /^at=(\d+)$/m;
// Order of the search path that Forge-X's klippy hands to its scripts.
const PROGRAM_DIRS = ['sbin', 'usr/sbin', 'bin', 'usr/bin'];

type Files = ReadonlyMap<string, FileMap>;

/** Follows links in the last part of a path, as far as they are stored in the inode. Null if that does not end at a file. */
export function resolve(fs: FsMap, files: Files, start: string): string | null {
  let path = start;
  for (let i = 0; i < 8; i++) {
    if (files.has(path)) return path;
    const target = fs.links.get(path);
    if (target === undefined) return null;
    const parts = target.startsWith('/') ? [] : path.split('/').slice(0, -1);
    for (const part of target.split('/')) {
      if (part === '..') parts.pop();
      else if (part !== '' && part !== '.') parts.push(part);
    }
    path = parts.join('/');
  }
  return null;
}

/** The last command runs in the background, and none replaces the shell. */
export function returns(script: string): boolean {
  const commands = script.replaceAll('\\\n', ' ').split(/\r\n|\n|\r/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return (commands.at(-1)?.endsWith('&') ?? false) && !commands.some((c) => /^exec\s/.test(c));
}

/**
 * Whether the lsblk that a script finds first is a program of its own.
 *
 * Forge-X asks `lsblk -dnro FSTYPE DEVICE` before it mounts a stick
 * (.shell/boot/usb_storage.sh, tag 1.4.2) and has no other way. The applet of
 * BusyBox knows no options; it is a link, symbolic or hard, to busybox.
 */
export function readsSticks(fs: FsMap, files: Files): boolean {
  const first = PROGRAM_DIRS.map((d) => resolve(fs, files, `${d}/lsblk`)).find((path) => path !== null);
  return first !== undefined && !files.get(first)!.paths.some((path) => path.endsWith('/busybox'));
}

export interface AddOns {
  /** What the base system lacks for add-ons. */
  lacks: string[];
  /** Whether Forge-X can read a stick. */
  readsSticks: boolean;
  /** Sector of the random seed. */
  seed: number | null;
}

export function inspect(fd: number, diskSize: number): AddOns {
  const root = readGpt(fd, diskSize).find((p) => p.name === 'rootfs');
  const fs = root ? mapPartition(fd, root.start, root.end) : null;
  if (!fs) return { lacks: ['root file system'], readsSticks: false, seed: null };
  const files = new Map(fs.files.flatMap((item) => item.paths.map((path) => [path, item] as const)));
  const lacks: string[] = [];
  const newEnough = [...files.keys()].some((path) => {
    const [, major, minor] = GLIBC.exec(path) ?? [];
    return major !== undefined && (Number(major) - GLIBC_MIN[0] || Number(minor) - GLIBC_MIN[1]) >= 0;
  });
  if (!newEnough) lacks.push('glibc 2.25');
  for (const path of ['bin/bash', 'usr/bin/python3']) if (resolve(fs, files, path) === null) lacks.push(`/${path}`);
  const script = files.get(START_SCRIPT);
  if (!script || !returns(readFile(fd, script).toString('utf8'))) lacks.push(`/${START_SCRIPT} that returns`);
  const seed = files.get(SEED_SCRIPT);
  const sector = seed && SEED_SECTOR.exec(readFile(fd, seed).toString('utf8'))?.[1];
  return { lacks, readsSticks: !lacks.length && readsSticks(fs, files), seed: sector ? Number(sector) : null };
}
