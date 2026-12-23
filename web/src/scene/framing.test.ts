// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import { Vector3 } from 'three';
import { boxOf, type Extent, fitOutline, follow, frameOf, frameOfPart, hasLeft, hasNames, inBands, taken } from './framing';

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

test('the head has left the part at the end of a print, and not between two beads', () => {
  // Over the part, lifted for a move, on the way to a second part, and still laying a skirt.
  expect(hasLeft(cube, [0, 0, 10.4], 60)).toBe(false);
  expect(hasLeft(cube, [80, 80, 10.4], 3)).toBe(false);
  expect(hasLeft(cube, [80, 80, 10], 0)).toBe(false);
  // The bed goes down at once; a head that only drives away takes a little longer to tell.
  expect(hasLeft(cube, [0, 0, 100], 2)).toBe(true);
  expect(hasLeft(cube, [110, 20, 10], 5)).toBe(true);
});

test('the part that is left stands whole in the middle of the picture', () => {
  for (const aspect of [0.8, 1.2, 1.8, 2.3, 3.5]) {
    for (const [top, z] of [[0.6, 100], [19, 100], [10, 10], [180, 200]] as const) {
      const part = { x0: 20, x1: 90, y0: -70, y1: 0, top };
      const f = frameOfPart(part, z);
      for (const x of [part.x0, part.x1]) for (const y of [part.y0, part.y1]) for (const up of [-z, top - z]) {
        const [u, v] = seen(f, aspect, x, y, up);
        expect(Math.abs(u)).toBeLessThan(1);
        expect(Math.abs(v)).toBeLessThan(0.9);
      }
    }
  }
});

test('the picture of the camera is the largest of its shape in what is free', () => {
  expect(boxOf(4 / 3, 1366, 768, { left: 0, right: 0, top: 34, bottom: 64 })).toEqual({ x: 237, y: 34, w: 893, h: 670 });
  expect(boxOf(4 / 3, 390, 500, { left: 0, right: 0, top: 20, bottom: 64 })).toEqual({ x: 0, y: 82, w: 390, h: 293 });
  // Never without a size, however little is left.
  expect(boxOf(4 / 3, 60, 40, { left: 40, right: 40, top: 30, bottom: 30 }).w).toBeGreaterThan(0);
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

describe('an outline below notes', () => {
  // A box 200 wide and 100 high, seen from the front in a picture 400 by 400.
  const box = [-100, 100].flatMap((x) => [-50, 50].map((y) => new Vector3(x, y, 0)));
  const look = (notes: number, h = 400, w = 400, wide = 0, keeps = 1) => {
    const o = { az: 0, el: 0, fov: 30, w, h, inset: { top: 0, right: 0, bottom: 0, left: 0 }, notes: { w: wide, h: notes, keeps } };
    const { target, distance } = fitOutline(box, o);
    // Upper and left edge of the box, px.
    const px = h / 2 / (distance * Math.tan((15 * Math.PI) / 180));
    return { top: h / 2 - (50 - target.y) * px, left: w / 2 - (100 + target.x) * px, distance };
  };

  test('goes down as far as the notes reach, at the same size', () => {
    expect(look(0).top).toBeCloseTo(100, 0);
    expect(look(140).top).toBeCloseTo(140, 0);
    expect(look(140).distance).toBeCloseTo(look(0).distance, 0);
  });
  test('stays in the picture', () => {
    expect(look(350).top).toBeCloseTo(200, 0);
    expect(look(150, 200).top).toBeCloseTo(0, 0);
  });
  test('goes beside them where it cannot go below', () => {
    // 400 wide and 200 high in a picture of 600 by 200: 200 free at the sides.
    expect(look(0, 200, 600, 150).left).toBeCloseTo(100, 0);
    expect(look(90, 200, 600, 150).left).toBeCloseTo(150, 0);
    expect(look(90, 200, 600, 150).distance).toBeCloseTo(look(0, 200, 600).distance, 0);
    expect(look(90, 200, 600, 350).left).toBeCloseTo(200, 0);
    // There is room below.
    expect(look(140, 400, 400, 150).left).toBeCloseTo(0, 0);
  });
  test('gets smaller only as far as it may, and no more than it must', () => {
    const full = look(0, 200, 400).distance;
    // 200 high in a picture of 200: 20 px of notes cost a tenth.
    expect(look(20, 200, 400, 300, 0.8).distance / full).toBeCloseTo(1 / 0.9, 1);
    expect(look(20, 200, 400, 300, 0.8).top).toBeCloseTo(20, 0);
    expect(look(100, 200, 400, 300, 0.8).distance / full).toBeCloseTo(1 / 0.8, 1);
    expect(look(20, 200, 400, 300).distance).toBeCloseTo(full, 0);
  });
});

test('names stand above and below the parts of a narrow or upright picture', () => {
  for (const [w, h, bands] of [[390, 500, true], [820, 1060, true], [620, 820, true], [1024, 690, false], [1440, 820, false], [844, 300, false]] as const)
    expect(inBands(w, h)).toBe(bands);
});

test('the open controls of a phone take a side, unless too little is left', () => {
  const at = (w: number, h: number, above: number, below: number, beside: number) => taken(w, h, { above, below, beside });
  expect(at(844, 300, 0, 230, 372)).toEqual({ right: 372, bottom: 0 });
  expect(at(640, 270, 0, 230, 372)).toEqual({ right: 372, bottom: 0 });
  expect(at(462, 300, 0, 230, 372)).toEqual({ right: 0, bottom: 0 });
  expect(at(390, 650, 0, 190, 390)).toEqual({ right: 0, bottom: 190 });
  expect(at(390, 650, 300, 190, 390)).toEqual({ right: 0, bottom: 190 });
  expect(at(320, 386, 0, 205, 320)).toEqual({ right: 0, bottom: 205 });
  expect(at(390, 330, 0, 190, 390)).toEqual({ right: 0, bottom: 0 });
  expect(at(1280, 640, 0, 200, 270)).toEqual({ right: 0, bottom: 0 });
  // The choice of the opening page lies in the middle below the printer, and at the right only in a low, wide picture.
  const choice = (w: number, h: number, below: number, beside: number) => taken(w, h, { above: 0, below, beside, middle: true });
  expect(choice(1366, 680, 180, 950)).toEqual({ right: 0, bottom: 180 });
  expect(choice(844, 300, 280, 330)).toEqual({ right: 330, bottom: 0 });
  expect(choice(390, 700, 240, 380)).toEqual({ right: 0, bottom: 240 });
  expect(choice(320, 400, 230, 310)).toEqual({ right: 0, bottom: 230 });
  expect(hasNames(390, 650)).toBe(true);
  expect(hasNames(390, 650, { above: 0, below: 190, beside: 390 })).toBe(false);
});
