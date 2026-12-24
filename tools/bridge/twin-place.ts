// Where the twin region of a machine lies: in shared memory if the host has it.
// QEMU maps the file and writes to it from its device models. On a busy disk
// such a write waited in btrfs for up to seconds, and the whole machine with it.
// SPDX-License-Identifier: GPL-2.0-or-later

import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AD5M_TWIN_REGION_SIZE } from './layout.ts';

const SHARED = '/dev/shm';
const PREFIX = 'ad5m-twin-';
/** In our directory: the process number of QEMU, which can outlive its starter. */
const OWNER = 'qemu';

export interface TwinPlace {
  twin: string;
  /** `pid` uses the file too. */
  usedBy(pid: number): void;
  /** Again and again without harm. */
  remove(): void;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** The file for a new machine, in a directory of its own in `shared`, or in `dir` if that is not possible. */
export function placeTwin(dir: string, shared = SHARED): TwinPlace {
  let own: string | null = null;
  try {
    clearDead(shared);
    own = mkdtempSync(join(shared, `${PREFIX}${process.pid}-`));
    const twin = join(own, 'twin.bin');
    // All of it now: a page that finds no room later would end QEMU.
    writeFileSync(twin, new Uint8Array(AD5M_TWIN_REGION_SIZE), { mode: 0o600 });
    const made = own;
    return { twin, usedBy: (pid) => note(join(made, OWNER), pid), remove: () => rmSync(made, { recursive: true, force: true }) };
  } catch {
    // No shared memory on this host, or no room in it.
    if (own) rmSync(own, { recursive: true, force: true });
    const twin = join(dir, 'twin.bin');
    rmSync(twin, { force: true });
    return { twin, usedBy: () => {}, remove: () => {} };
  }
}

function note(file: string, pid: number): void {
  try {
    writeFileSync(file, String(pid));
  } catch {
    // Shared memory is full now. The starter's number in the name has to do.
  }
}

/** Deletes the directories of this user whose starter and QEMU were killed. */
function clearDead(shared: string): void {
  for (const name of readdirSync(shared)) {
    const pid = new RegExp(`^${PREFIX}(\\d+)-`).exec(name)?.[1];
    const path = join(shared, name);
    if (pid === undefined || alive(Number(pid))) continue;
    try {
      const stat = lstatSync(path);
      if (stat.isDirectory() && stat.uid === process.getuid?.() && !usedStill(path)) rmSync(path, { recursive: true, force: true });
    } catch {
      // Another start was faster.
    }
  }
}

function usedStill(path: string): boolean {
  try {
    const pid = Number(readFileSync(join(path, OWNER), 'utf8'));
    return pid > 0 && alive(pid);
  } catch {
    return false;
  }
}
