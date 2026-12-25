// The files that licences.ts lists.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { included } from '../../tools/bootchain/own/licences.ts';

test('a C file that another one includes is listed', () => {
  const tree = mkdtempSync(join(tmpdir(), 'ad5m-licences-'));
  try {
    mkdirSync(join(tree, 'lib'));
    for (const name of ['a.c', 'part.c', 'a.h']) writeFileSync(join(tree, 'lib', name), '');
    writeFileSync(join(tree, 'lib/.a.o.cmd'), 'cmd_lib/a.o := gcc -c -o lib/a.o lib/a.c\ndeps_lib/a.o := \\\n  lib/a.h \\\n  lib/part.c \\\n');
    expect(included(tree, ['lib/a.c'])).toEqual(['lib/a.h', 'lib/part.c']);
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});
