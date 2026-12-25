// v1.0.0 kept its printers in the cache directory. This moves them to the data
// directory and leaves a link in the old place, so that v1.0.0 goes on with them
// after a rollback. Linux only: no other system has printers in an old place.
//
// Whoever ends this program at any moment leaves each printer whole under its
// old name, and the next start goes on from there.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, ftruncateSync, linkSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, renameSync, rmSync, statfsSync, type Stats, symlinkSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { madeWith } from './bridge/machine.ts';
import { type Lock, take } from './lock.ts';
import { mb } from './progress.ts';

const PRINTER = /^kept-(.+)-[^-]+\.img$/;
const STEP = 1024 * 1024;
/** Left free after a copy. */
const SPARE_BYTES = 100e6;
/** Beside the old name: the link before it takes that name. */
const LINK = '.link';
/** Beside the new name: a copy that is not whole, and the note that a whole one is that of the old place. */
const [PART, NOTE] = ['.moving', '.moved'];
/** Beside the new name: the printer there was reset, so the one in the old place must not follow it. */
const RESET = '.reset';

export interface Move {
  from: string;
  to: string;
  /** Its printers are locked by the caller in both places. */
  held: string;
  tell?: (text: string) => void;
  /** For tests: called before each change. */
  step?: (name: string) => void;
}

const look = (path: string): Stats | null => lstatSync(path, { throwIfNoEntry: false }) ?? null;
const code = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? '';

/** The user moved the cache elsewhere: `dir`, or one of the two above it, is a link. */
export const isLinked = (dir: string): boolean => [dir, dirname(dir), dirname(dirname(dir))].some((d) => look(d)?.isSymbolicLink());

/** Moves every printer that no other process has. What stays is left as it is and told, if it is not a link of the user. */
export async function movePrinters({ from, to, held, tell = console.log, step = () => {} }: Move): Promise<void> {
  const names = [...new Set([from, to].flatMap((dir) => readdirSync(dir)))].filter((name) => PRINTER.test(name)).sort();
  for (const name of names) {
    const version = PRINTER.exec(name)![1]!;
    const locks: (Lock | null)[] = [];
    try {
      if (version !== held) for (const dir of [from, to]) locks.push(await take(dir, version));
      if (!locks.includes(null)) one(join(from, name), join(to, name), tell, step);
    } catch (e) {
      tell(`The printer ${join(from, name)} stays there: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      for (const lock of locks) lock?.release();
    }
  }
}

/** For a new printer: v1.0.0 finds it too. */
export function linkPrinter(from: string, path: string, name: string): void {
  if (existsSync(path) && look(join(from, name)) === null) symlinkSync(path, join(from, name));
}

/** Before a reset of `path`. Another printer of that name in the old place is not gone on with, in this start or a later one. */
export function noteReset(from: string, path: string, name: string): void {
  const old = join(from, name);
  if (path !== old && existsSync(old) && !(look(old)!.isSymbolicLink() && readlinkSync(old) === path)) writeFileSync(path + RESET, '');
}

/** Whether the printer `name` in the old place stays behind after a reset of the one in `to`. */
export const isLeftBehind = (to: string, name: string): boolean => existsSync(join(to, name + RESET));

/** After a reset: v1.0.0 would stumble over a link that leads nowhere. */
export function unlinkPrinter(from: string, path: string, name: string): void {
  const old = join(from, name);
  if (look(old)?.isSymbolicLink() && readlinkSync(old) === path) unlinkSync(old);
}

function one(old: string, path: string, tell: (text: string) => void, step: (name: string) => void): void {
  for (const rest of [old + LINK, path + PART]) rmSync(rest, { force: true });
  const [is, there] = [look(old), look(path)];
  // The user or a new start made one there: the reset is done with.
  if (is === null || there !== null) rmSync(path + RESET, { force: true });
  const link = () => {
    step('link');
    symlinkSync(path, old + LINK);
    step('replace');
    renameSync(old + LINK, old);
    step('note');
    rmSync(path + NOTE, { force: true });
    rmSync(madeWith(old), { force: true });
  };
  if (is === null) return there === null ? undefined : link();
  if (is.isSymbolicLink() && readlinkSync(old) === path) {
    if (there === null) return unlinkSync(old);
    for (const rest of [path + NOTE, madeWith(old)]) rmSync(rest, { force: true });
    return;
  }
  if (there !== null) {
    const same = is.isFile() && (is.ino === there.ino && is.dev === there.dev || existsSync(path + NOTE) && is.size === there.size && hashOf(old) === hashOf(path));
    if (same) return link();
    rmSync(path + NOTE, { force: true });
    return tell(`Two printers have one name. This one goes on: ${path}. The other one is left alone: ${old}`);
  }
  if (existsSync(path + RESET)) return tell(`The printer with this name was reset, and the one in the old place is left alone: ${old}. To go on with it, move it to ${path}`);
  if (!is.isFile()) return;
  // A QEMU that outlived its starter.
  if (Bun.which('flock') && Bun.spawnSync(['flock', '--exclusive', '--nonblock', old, 'true']).exitCode !== 0) throw new Error('a QEMU still uses it.');
  step('mode');
  chmodSync(old, 0o600);
  // First, so that the printer is never there without it. One of another printer of that name does not count.
  step('made with');
  if (existsSync(madeWith(old))) copyFileSync(madeWith(old), madeWith(path));
  else rmSync(madeWith(path), { force: true });
  step('place');
  try {
    linkSync(old, path);
  } catch (e) {
    if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EMLINK'].includes(code(e))) throw e;
    copy(old, path, is, tell, step);
  }
  sync(dirname(path));
  link();
  tell(`The printer moved to ${path}. A link stays in the old place.`);
}

function sync(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The data of a file in pieces; `at` of each. */
function* pieces(fd: number): Generator<{ data: Uint8Array; at: number }> {
  const buffer = new Uint8Array(STEP);
  for (let at = 0, n: number; (n = readSync(fd, buffer, 0, STEP, at)) > 0; at += n) yield { data: buffer.subarray(0, n), at };
}

function hashOf(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const hash = createHash('sha256');
    for (const { data } of pieces(fd)) hash.update(data);
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

/** To another file system: `path` appears when the copy is read again and equal. Empty parts stay empty. */
function copy(old: string, path: string, { size, blocks, atime, mtime }: Stats, tell: (text: string) => void, step: (name: string) => void): void {
  const { bavail, bsize } = statfsSync(dirname(path));
  const [need, free] = [blocks * 512 + SPARE_BYTES, bavail * bsize];
  if (free < need) throw new Error(`${dirname(path)} needs ${mb(need)} of free disk space, but has ${mb(free)}.`);
  tell(`Copying a printer, ${mb(blocks * 512)}, to ${path}`);
  const part = path + PART;
  const zero = new Uint8Array(STEP);
  try {
    step('copy');
    const [source, target] = [openSync(old, 'r'), openSync(part, 'wx', 0o600)];
    const hash = createHash('sha256');
    try {
      ftruncateSync(target, size);
      for (const { data, at } of pieces(source)) {
        hash.update(data);
        if (Buffer.compare(data, zero.subarray(0, data.length)) !== 0) for (let done = 0; done < data.length;) done += writeSync(target, data, done, data.length - done, at + done);
      }
      step('sync');
      fsyncSync(target);
    } finally {
      closeSync(source);
      closeSync(target);
    }
    if (hashOf(part) !== hash.digest('hex')) throw new Error('the copy differs from it.');
    // The one used last comes first.
    utimesSync(part, atime, mtime);
    step('say');
    writeFileSync(path + NOTE, '');
    step('name');
    renameSync(part, path);
  } catch (e) {
    for (const rest of [part, path + NOTE]) rmSync(rest, { force: true });
    if (code(e) === 'ENOSPC') throw new Error(`${dirname(path)} has too little free disk space.`);
    throw e;
  }
}
