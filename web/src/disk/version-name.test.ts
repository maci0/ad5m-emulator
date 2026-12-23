// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { versionName } from './source-picker';

const list = (...v: string[]) => v.map((version) => ({ version }));

test('"newest" stands only beside an older version', () => {
  const both = list('5.2.0', '5.1.9');
  expect(both.map((f) => versionName(f.version, both, both))).toEqual(['5.2.0, newest', '5.1.9']);
  expect(versionName('5.1.9', list('5.1.9'), list('5.1.9'))).toBe('5.1.9');
});

test('the next version is not called newest when the files of the newest are missing', () => {
  expect(versionName('5.1.9', list('5.1.9', '5.1.8'), list('5.2.0', '5.1.9', '5.1.8'))).toBe('5.1.9');
});
