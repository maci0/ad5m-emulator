// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { type Extent, follow, frameOf } from './framing';

const AZ = -20;
/** Place of a point in the picture, -1 to 1 across and up. */
function seen(f: ReturnType<typeof frameOf>, aspect: number, x: number, y: number, up: number): [number, number] {
  const a = (AZ * Math.PI) / 180;
  const h = Math.max(f.h, f.w / aspect);
  return [((x - f.x) * Math.cos(a) + (y - f.y) * Math.sin(a)) / ((h * aspect) / 2), (up - f.up) / (h / 2)];
}
const cube: Extent = { x0: -10, x1: 10, y0: -10, y1: 10, top: 10 };

test('the nozzle and the layer are in the picture wherever it prints', () => {
  for (const aspect of [0.8, 1.2, 1.8, 2.3, 3.5]) {
    for (const top of [0.2, 10, 60, 200]) {
      for (const [x, y] of [[0, 0], [10, 10], [-110, 80], [110, -110], [-70, 80]] as const) {
        const f = frameOf({ ...cube, top }, [x, y, top], aspect, AZ);
        const [u, v] = seen(f, aspect, x, y, 0);
        expect(Math.abs(u)).toBeLessThan(0.7);
        expect(Math.abs(v)).toBeLessThan(0.7);
      }
    }
  }
});

test('while the nozzle stays over the part, the view stands still', () => {
  const a = frameOf(cube, [-10, -10, 10], 1.8, AZ);
  expect(frameOf(cube, [10, 10, 10], 1.8, AZ)).toEqual(a);
  expect([a.x, a.y]).toEqual([0, 0]);
});

test('the hot end stays in view above the nozzle, and the picture grows with the part', () => {
  const low = frameOf({ ...cube, top: 0.2 }, [0, 0, 0.2], 1.8, AZ);
  const high = frameOf({ ...cube, top: 60 }, [0, 0, 60], 1.8, AZ);
  for (const f of [low, high]) expect(seen(f, 1.8, 0, 0, 40)[1]).toBeLessThanOrEqual(1);
  expect(high.h).toBeGreaterThan(low.h);
  expect(seen(high, 1.8, 0, 0, -60)[1]).toBeGreaterThan(-1);
});

test('without plastic it looks at the nozzle', () => {
  const f = frameOf(null, [-37, 21, 83], 1.8, AZ);
  expect([f.x, f.y]).toEqual([-37, 21]);
});

test('follows smoothly, or at once', () => {
  const a = frameOf(cube, [0, 0, 10], 1.8, AZ);
  const b = frameOf(cube, [110, 0, 10], 1.8, AZ);
  expect(follow(null, b, 0.016)).toEqual(b);
  expect(follow(a, b, Infinity)).toEqual(b);
  const step = follow(a, b, 0.1).x;
  expect(step).toBeGreaterThan(a.x);
  expect(step).toBeLessThan(b.x);
});
