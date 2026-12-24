// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { terminalFor } from './terminal.ts';

test('the first terminal that is there runs the program and stays open after it', () => {
  const has = (...names: string[]) => (name: string) => (names.includes(name) ? `/usr/bin/${name}` : null);
  expect(terminalFor('/a b/x', has('xterm', 'konsole'))!.slice(0, 4)).toEqual(['konsole', '-e', 'sh', '-c']);
  expect(terminalFor('/a b/x', has())).toBeNull();
  const [, ...command] = terminalFor("/bin/echo", has('kitty'))!;
  expect(Bun.spawnSync(command, { stdin: new Blob(['\n']) }).stdout.toString()).toBe('\n\nEnter closes this window. ');
});
