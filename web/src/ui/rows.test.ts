// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { GAP, inRows, type Tag } from './rows';

const W = 390;
const NEAR = 100;
const FAR = NEAR - GAP - 6;
/** Parts of the exploded view on a phone: position across it, down it, and width of the name. */
const tag = (x: number, y: number, width: number): Tag => ({ x, y, width, outer: false });
const PLAIN = [tag(36, 220, 88), tag(222, 293, 65), tag(235, 148, 26), tag(256, 180, 59), tag(366, 265, 64)];

/** Smallest distance of a line of the outer row from a name of the inner one. */
function clear(tags: readonly Tag[]): number {
  const at = inRows(tags, W, NEAR, FAR);
  let least = Infinity;
  tags.forEach((o, i) => {
    if (!o.outer) return;
    const from = FAR + GAP / 2;
    for (const y of [NEAR - GAP / 2, NEAR, NEAR + GAP / 2]) {
      const x = at[i]!.start + ((o.x - at[i]!.start) * (y - from)) / (o.y - from);
      tags.forEach((t, j) => {
        if (!t.outer) least = Math.min(least, Math.max(at[j]!.x - x, x - at[j]!.x - t.width));
      });
    }
  });
  return least;
}

function apart(tags: readonly Tag[]): boolean {
  const at = inRows(tags, W, NEAR, FAR);
  return tags.every((a, i) => at[i]!.x >= 7.9 && at[i]!.x + a.width <= W - 7.9 && tags.every((b, j) => i === j || a.outer !== b.outer || at[i]!.x + a.width <= at[j]!.x || at[j]!.x + b.width <= at[i]!.x));
}

test('no line of the outer row touches a name of the inner one', () => {
  const tags = PLAIN.map((t) => ({ ...t }));
  expect(clear(tags)).toBeGreaterThanOrEqual(5.9);
  expect(apart(tags)).toBe(true);
});

test('names stay clear while the parts turn', () => {
  const tags = PLAIN.map((t) => ({ ...t }));
  let changes = 0;
  for (let a = 0; a <= 60; a++) {
    const was = tags.map((t) => t.outer).join();
    tags.forEach((t, i) => (t.x = W / 2 + (PLAIN[i]!.x - W / 2) * Math.cos(a / 60) + (i - 2) * 25 * Math.sin(a / 60)));
    expect(clear(tags)).toBeGreaterThanOrEqual(5.9);
    expect(apart(tags)).toBe(true);
    if (a && was !== tags.map((t) => t.outer).join()) changes++;
  }
  expect(changes).toBeLessThanOrEqual(3);
});

test('one name stands over its part, none is fine too', () => {
  expect(inRows([tag(200, 200, 60)], W, NEAR, FAR)).toEqual([{ x: 170, start: 200 }]);
  expect(inRows([], W, NEAR, FAR)).toEqual([]);
});
