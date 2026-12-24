// Locks between processes of this user.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';

export interface Lock { release(): void }

/** Holds `what` in `dir` until this process ends, or null if another one has it. An abstract socket: the kernel removes it with the process. */
export async function take(dir: string, what: string): Promise<Lock | null> {
  mkdirSync(dir, { recursive: true });
  const id = createHash('sha256').update(`${realpathSync(dir)}\0${what}`).digest('hex');
  const lock = createServer((s) => s.destroy());
  const got = await new Promise<boolean>((done, fail) => {
    lock.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? done(false) : fail(e)));
    lock.listen(`\0ad5m-emulator-${id}`, () => done(true));
  });
  if (!got) return null;
  lock.unref();
  return { release: () => void lock.close() };
}
