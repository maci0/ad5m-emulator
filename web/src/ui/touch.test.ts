// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { toPixel } from './touch';

test('a place on the display becomes a panel pixel, 800 by 480 from the top left', () => {
  expect(toPixel(0, 0)).toEqual({ x: 0, y: 0 });
  expect(toPixel(0.5, 0.5)).toEqual({ x: 400, y: 240 });
  expect(toPixel(1, 1)).toEqual({ x: 799, y: 479 });
  expect(toPixel(-0.2, 1.4)).toEqual({ x: 0, y: 479 });
});
