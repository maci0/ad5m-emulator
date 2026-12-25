// Where the program keeps its files on each system.
// SPDX-License-Identifier: GPL-2.0-or-later

import { posix, win32 } from 'node:path';
import type { System } from './bridge/system.ts';

export interface Places {
  /** Downloads and what is made from them. It can be deleted. */
  dir: string;
  /** Kept printers. */
  printers: string;
  /** Where v1.0.0 kept them, if that is another place. */
  before?: string;
  /** Why the printers stay in the cache directory, for the user. */
  stay?: string;
  /** How the user names another place, for messages. */
  elsewhere: string;
}

const NAME = 'ad5m-emulator';

/** Each system ignores a path in the environment that is not absolute, as the XDG specification says for Linux. */
export function placesOf(system: System, env: Readonly<Record<string, string | undefined>>, home: string): Places {
  if (system === 'windows') {
    const local = env['LOCALAPPDATA'];
    const root = win32.join(local && win32.isAbsolute(local) ? local : win32.join(home, 'AppData\\Local'), NAME);
    return { dir: win32.join(root, 'cache'), printers: win32.join(root, 'printers'), elsewhere: '$env:LOCALAPPDATA = "DIR" before the command' };
  }
  if (system === 'macos') {
    const library = posix.join(home, 'Library');
    return { dir: posix.join(library, 'Caches', NAME), printers: posix.join(library, 'Application Support', NAME, 'printers'), elsewhere: 'HOME=DIR before the command' };
  }
  const named = (name: string) => {
    const path = env[name];
    return path && posix.isAbsolute(path) ? path : undefined;
  };
  const [cache, data] = [named('XDG_CACHE_HOME'), named('XDG_DATA_HOME')];
  const dir = posix.join(cache ?? posix.join(home, '.cache'), NAME, 'local');
  const elsewhere = 'XDG_CACHE_HOME=DIR XDG_DATA_HOME=DIR before the command';
  // The user chose that place, for the printers too when there was no other.
  if (cache !== undefined && data === undefined) return { dir, printers: dir, stay: `XDG_CACHE_HOME is set and XDG_DATA_HOME is not, so printers are kept in ${dir}.`, elsewhere };
  return { dir, printers: posix.join(data ?? posix.join(home, '.local/share'), NAME, 'printers'), before: dir, elsewhere };
}
