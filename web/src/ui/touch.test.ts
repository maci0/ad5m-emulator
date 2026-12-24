// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { Pen, type TouchPoint, toPixel } from './touch';

test('a place on the display becomes a panel pixel, 800 by 480 from the top left', () => {
  expect(toPixel(0, 0)).toEqual({ x: 0, y: 0 });
  expect(toPixel(0.5, 0.5)).toEqual({ x: 400, y: 240 });
  expect(toPixel(1, 1)).toEqual({ x: 799, y: 479 });
  expect(toPixel(-0.2, 1.4)).toEqual({ x: 0, y: 479 });
});

test('a finger that is not on the display is not lifted from it', () => {
  // The Display tab lifts it when it is left. The page takes every word for a touch and then asks before a restart.
  const sent: TouchPoint[] = [];
  const pen = new Pen(() => true, (p) => sent.push(p), () => {});
  pen.lift();
  expect(sent).toEqual([]);
  pen.press(0, 0);
  pen.lift();
  pen.lift();
  expect(sent).toEqual([{ x: 0, y: 0, down: true }, { x: 0, y: 0, down: false }]);
  // The arrow keys move the place without a touch.
  pen.at = { x: 9, y: 9 };
  pen.lift();
  expect(sent).toHaveLength(2);
});
