// For a start by double click. A file manager in Linux gives the program no
// terminal, so nobody would see the address, or be able to end it. macOS and
// Windows open one by themselves.
// SPDX-License-Identifier: GPL-2.0-or-later

import { closeSync, fstatSync, openSync } from 'node:fs';

/** Set for the start in the terminal, so that it does not open another one. */
const OPENED = 'AD5M_IN_TERMINAL';
/** Programs and what stands before the command. The first two are the choice of the user or the system. */
const TERMINALS: readonly (readonly string[])[] = [['xdg-terminal-exec'], ['x-terminal-emulator', '-e'], ['gnome-terminal', '--'], ['konsole', '-e'],
  ['xfce4-terminal', '-x'], ['kitty'], ['alacritty', '-e'], ['foot'], ['xterm', '-e']];
/** The window stays until its user has read why the program ended. */
const SCRIPT = '"$0"; printf "\\nEnter closes this window. "; read -r _';

export const terminalFor = (path: string, which: (name: string) => string | null = Bun.which): string[] | null => {
  const found = TERMINALS.find(([name]) => which(name!) !== null);
  return found ? [...found, 'sh', '-c', SCRIPT, path] : null;
};

function hasTerminal(): boolean {
  try {
    closeSync(openSync('/dev/tty', 'r'));
    return true;
  } catch {
    return false;
  }
}

/** Not for a start by a script: that has a terminal, arguments, or a file for the messages. */
const byDoubleClick = (): boolean => process.platform === 'linux' && process.argv.length === 2 && !process.env[OPENED]
  && Boolean(process.env['DISPLAY'] || process.env['WAYLAND_DISPLAY']) && !process.stdout.isTTY && !fstatSync(1).isFile() && !hasTerminal();

/** True if the program starts anew in a terminal window, and this process has nothing more to do. */
export function movedToTerminal(): boolean {
  const command = byDoubleClick() ? terminalFor(process.execPath) : null;
  if (!command) return false;
  Bun.spawn(command, { env: { ...process.env, [OPENED]: '1' }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: true }).unref();
  return true;
}
