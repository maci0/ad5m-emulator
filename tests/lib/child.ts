// Child processes that do not outlive the test that started them. Linux only.
// SPDX-License-Identifier: GPL-2.0-or-later

import { dlopen, FFIType, ptr } from 'bun:ffi';
import { closeSync } from 'node:fs';
import { TimeoutError, within } from './wait.ts';

/** Seconds between SIGTERM and SIGKILL when the test is gone. */
const GRACE = 10;

// The same numbers on every architecture: include/uapi/asm-generic/unistd.h.
const PIDFD_SEND_SIGNAL = 424;
const PIDFD_OPEN = 434;
const POLLIN = 1;
const SIGKILL = 9;

const { symbols: libc } = dlopen('libc.so.6', {
  syscall: { args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64], returns: FFIType.i64 },
  poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
});

export type Child = Bun.Subprocess<Bun.SpawnOptions.Writable, Bun.SpawnOptions.Readable, Bun.SpawnOptions.Readable>;

export interface Options {
  env?: Record<string, string | undefined>;
  cwd?: string;
  stdin?: 'ignore' | 'pipe';
  stdout?: 'ignore' | 'inherit' | 'pipe' | Bun.BunFile;
  stderr?: 'ignore' | 'inherit' | 'pipe' | Bun.BunFile;
}

/** Ends of the guards, by the pid of what they watch. */
const guards = new Map<number, Bun.Subprocess<'pipe', 'ignore', 'ignore'>>();

/**
 * A process that gets SIGTERM when this one is gone.
 *
 * That holds however the test ends, SIGKILL included. SIGTERM lets QEMU close
 * its disks and sockets. It acts on it in its main loop only, which a long
 * clock_step holds up for hours, so a guard sends SIGKILL if the process is
 * still there `grace` seconds later.
 */
export function start(command: readonly string[], options: Options = {}, grace = GRACE): Child {
  const child: Child = Bun.spawn(['setpriv', '--pdeathsig', 'TERM', ...command], { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', ...options });
  let fd = -1;
  try {
    fd = Number(libc.syscall(PIDFD_OPEN, child.pid, 0, 0, 0));
    if (fd < 0) throw new Error(`no pidfd for process ${child.pid}`);
    // stdin is never written to: it ends when this process does.
    const guard = Bun.spawn([process.execPath, import.meta.path, String(grace)], { stdio: ['pipe', 'ignore', 'ignore', fd], detached: true });
    guards.set(child.pid, guard);
    void guard.exited.then(() => guards.delete(child.pid));
  } catch (e) {
    child.kill('SIGKILL');
    throw e;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
  return child;
}

/** For waits: throws once the process has ended. */
export const mustRun = (child: Child) => (): void => {
  if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the process ended with ${child.exitCode ?? child.signalCode}`);
};

/** SIGTERM, and SIGKILL after `limit` seconds. */
export async function stop(child: Child, limit = 10): Promise<void> {
  const guard = guards.get(child.pid);
  child.kill('SIGTERM');
  try {
    await within('end of the process', child.exited, limit);
  } catch (e) {
    if (!(e instanceof TimeoutError)) throw e;
    child.kill('SIGKILL');
    await within('end of the process', child.exited, limit);
  }
  if (guard) {
    await guard.stdin.end();
    await within('end of the guard', guard.exited, GRACE + 5);
  }
}

/** Waits for the process of the pidfd, or for the end of stdin. */
function watch(pidfd: number, grace: number): void {
  // struct pollfd: int fd, short events, short revents.
  const ended = (fds: readonly number[], ms: number): boolean => {
    const polled = new DataView(new ArrayBuffer(8 * fds.length));
    fds.forEach((fd, i) => {
      polled.setInt32(8 * i, fd, true);
      polled.setInt16(8 * i + 4, POLLIN, true);
    });
    // Again if a signal interrupts it.
    while (libc.poll(ptr(polled), fds.length, ms) < 0);
    return polled.getInt16(6, true) !== 0;
  };
  if (ended([pidfd, 0], -1)) return;
  if (!ended([pidfd], grace * 1000)) libc.syscall(PIDFD_SEND_SIGNAL, pidfd, SIGKILL, 0, 0);
}

if (import.meta.main) watch(3, Number(process.argv[2]));
