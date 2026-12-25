// Directories that go with the test that made them.
// SPDX-License-Identifier: GPL-2.0-or-later

import { accessSync, constants, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made = new Set<string>();

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Shared memory, or TMPDIR: a busy disk holds up a mapped twin file, an overlay and a saved machine for many seconds. */
export const MEMORY = process.env.TMPDIR ?? (writable('/dev/shm') ? '/dev/shm' : tmpdir());

/**
 * A new directory in `below`.
 *
 * It is there until discard(), or until SIGTERM or SIGINT ends the process.
 * `bun test` has no exit event at a normal end, so a test calls discard().
 */
export function temporary(name: string, below = tmpdir()): string {
  const dir = mkdtempSync(join(below, `ad5m-${name}-`));
  made.add(dir);
  return dir;
}

export function discard(dir: string): void {
  made.delete(dir);
  // Again if a machine that is ending has just written to it.
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

// Without a handler SIGINT ends `bun test` with status 0.
for (const [signal, status] of [['SIGTERM', 143], ['SIGINT', 130]] as const) process.once(signal, () => process.exit(status));
process.on('exit', () => made.forEach(discard));
