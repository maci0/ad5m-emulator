// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { topDown } from './chamber';

test('the picture stands upright', () => {
  // Two pixels wide, three high; each row is filled with its number from the bottom.
  const px = Uint8Array.from({ length: 24 }, (_, i) => Math.floor(i / 8));
  expect([...topDown(px, 2, 3)]).toEqual([2, 1, 0].flatMap((v) => Array<number>(8).fill(v)));
});
