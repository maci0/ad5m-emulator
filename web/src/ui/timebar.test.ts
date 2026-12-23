// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { parts } from './timebar';

test('each part of the time bar ends where the next begins, the last with the recording', () => {
  expect(parts([{ label: 'Power on', at: 0 }, { label: 'Kernel', at: 2 }, { label: 'Done', at: 90 }], 100)).toEqual([
    { label: 'Power on', start: 0, end: 2 },
    { label: 'Kernel', start: 2, end: 90 },
    { label: 'Done', start: 90, end: 100 },
  ]);
});

test('a late first chapter and a recording without chapters leave no gap', () => {
  expect(parts([{ label: 'Kernel', at: 3 }], 10)).toEqual([
    { label: '', start: 0, end: 3 },
    { label: 'Kernel', start: 3, end: 10 },
  ]);
  expect(parts([], 10)).toEqual([{ label: '', start: 0, end: 10 }]);
});
