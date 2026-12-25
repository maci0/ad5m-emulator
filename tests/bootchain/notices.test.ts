// The notices that notices.ts finds in the head of a source file.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { licence, NO_NOTICE } from '../../tools/bootchain/own/notices.ts';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-notices-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const of = (text: string): string => {
  const path = join(dir, 'file.h');
  writeFileSync(path, text);
  return licence(path);
};

test('the notice of Carnegie Mellon is MIT-CMU', () => {
  // Head of core/arch/arm/include/kernel/unwind.h of optee_os 3.7.0.
  expect(of(`/*-
 * Copyright (c) 2015, Linaro Limited
 * Copyright (c) 1991,1990 Carnegie Mellon University
 * All Rights Reserved.
 *
 * Permission to use, copy, modify and distribute this software and its
 * documentation is hereby granted, provided that both the copyright
 * notice and this permission notice appear in all copies of the
 * software, derivative works or modified versions, and any portions
 * thereof, and that both notices appear in supporting documentation.
 */
`)).toBe('MIT-CMU');
});

for (const sign of ['Permission to use, copy\n * and sell this is granted', 'Copyright (c) 1990 Somebody. All rights\n * reserved.', 'SPDX-FileCopyrightText: Somebody']) {
  test(`a notice that is not known stops with the name of the file: ${JSON.stringify(sign)}`, () => {
    expect(() => of(`/*\n * ${sign}\n */\n`)).toThrow(/file\.h: unknown notice/);
  });
}

test('a file of zlib that points to its notice', () => {
  expect(of('/*\n * See zlib.h for conditions of\n * distribution and use.\n */\n')).toBe('Zlib');
});

test('no notice is said only without any', () => {
  expect(of('/* Copyright (C) 1991, 1992  Linus Torvalds */\nint x;\n')).toBe(NO_NOTICE);
});
