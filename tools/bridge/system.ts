// What the native machine needs from the system that it runs on, and each
// system does in its own way: docs/native-qemu.md.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readdirSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { basename, dirname } from 'node:path';

export type System = 'linux' | 'macos' | 'windows';
export const SYSTEM: System = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';

/** Longest path of a UNIX socket, without the zero at its end: sun_path of each system. */
export const socketBytes = (system: System): number => (system === 'macos' ? 103 : 107);

/** Exit code of `ownDisk` for a disk that another QEMU has. */
export const TAKEN = 75;

/** `command` ends with this process, however that ends. In Windows, Bun puts its children into a job that does it. */
export const tied = (command: string[], signal: 'TERM' | 'KILL' = 'TERM'): string[] => (SYSTEM === 'linux' && Bun.which('setpriv') ? ['setpriv', '--pdeathsig', signal, '--', ...command] : command);

/** The same for QEMU, which has an option for it. Its place in macOS, where there is no pdeathsig. */
export const tiedQemu = (command: string[], system: System = SYSTEM): string[] => (system === 'macos' ? [...command, '-run-with', 'exit-with-parent=on'] : tied(command, 'KILL'));

/** QEMU itself holds the lock on `disk`: another one that outlived its starter must not write to it as well. Elsewhere it cannot outlive it, and the starter has a lock. */
export const ownDisk = (disk: string, command: string[], system: System = SYSTEM): string[] =>
  system === 'linux' ? ['flock', '--exclusive', '--nonblock', '--no-fork', '--conflict-exit-code', String(TAKEN), disk, ...command] : command;

/** Whether `path` is there. Windows opens no socket as a file, and so existsSync() does not see it. */
export function isListed(path: string): boolean {
  try {
    return readdirSync(dirname(path)).includes(basename(path));
  } catch {
    return false;
  }
}

/** Stops the machine for a while and ends it. */
export interface Control {
  pause(on: boolean): void;
  end(): void;
}

export const bySignals = (qemu: { kill(signal?: NodeJS.Signals): void }): Control => ({
  pause: (on) => qemu.kill(on ? 'SIGSTOP' : 'SIGCONT'),
  end: () => {
    qemu.kill('SIGCONT');
    qemu.kill('SIGTERM');
  },
});

/** Windows has no such signals. `path`: a control socket of its own, since each has one client at a time. */
export class ByQmp implements Control {
  private readonly sock: Socket;

  constructor(path: string) {
    this.sock = connect(path);
    // The end of QEMU is seen elsewhere.
    this.sock.on('error', () => {});
    this.sock.resume();
    this.say('qmp_capabilities');
  }

  pause(on: boolean): void {
    this.say(on ? 'stop' : 'cont');
  }

  end(): void {
    this.say('quit');
  }

  private say(execute: string): void {
    if (!this.sock.destroyed) this.sock.write(`${JSON.stringify({ execute })}\n`);
  }
}
