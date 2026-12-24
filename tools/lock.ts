// Locks between processes of this user. The system releases them when their
// process ends, however it ends.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { closeSync, constants, mkdirSync, openSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SYSTEM } from './bridge/system.ts';

export interface Lock { release(): void }

/** open(2) of macOS: the lock of flock(2) with the file, and an error instead of a wait. */
const O_EXLOCK = 0x20;

/** Holds `what` in `dir` until this process ends, or null if another one has it. */
export async function take(dir: string, what: string): Promise<Lock | null> {
  mkdirSync(dir, { recursive: true });
  const id = createHash('sha256').update(`${realpathSync(dir)}\0${what}`).digest('hex');
  if (SYSTEM === 'macos') return byFile(id);
  // An abstract socket or a named pipe: no file stays.
  return byAddress(`${SYSTEM === 'windows' ? '\\\\.\\pipe\\' : '\0'}ad5m-emulator-${id}`);
}

async function byAddress(address: string): Promise<Lock | null> {
  const lock = createServer((s) => s.destroy());
  const got = await new Promise<boolean>((done, fail) => {
    // EACCES: a pipe of that name that belongs to a process with more rights.
    lock.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' || SYSTEM === 'windows' && e.code === 'EACCES' ? done(false) : fail(e)));
    lock.listen(address, () => done(true));
  });
  if (!got) return null;
  lock.unref();
  return { release: () => void lock.close() };
}

/** Not in a directory for temporary files: a lock whose file is cleaned away holds nobody off. */
function byFile(id: string): Lock | null {
  const dir = join(homedir(), 'Library/Application Support/ad5m-emulator/locks');
  mkdirSync(dir, { recursive: true });
  try {
    const fd = openSync(join(dir, id), constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK, 0o600);
    return { release: () => closeSync(fd) };
  } catch (e) {
    if (['EAGAIN', 'EWOULDBLOCK'].includes((e as NodeJS.ErrnoException).code ?? '')) return null;
    throw e;
  }
}
