// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import { address, clampRange, flight, MIN_SPAN, placeLabels, SPACE, ticks, WHOLE, zoomAt } from './scale';

const span = (r: { lo: number; hi: number }) => r.hi - r.lo;

describe('address scale', () => {
  test('zooming keeps the address under the pointer', () => {
    const r = zoomAt(WHOLE, 0.25, 0.5);
    expect(r.lo + span(r) * 0.25).toBeCloseTo(SPACE * 0.25, 0);
    expect(span(r)).toBe(SPACE / 2);
  });

  test('stays inside 4 GiB and above the smallest span', () => {
    expect(zoomAt(WHOLE, 0.5, 4)).toEqual(WHOLE);
    expect(span(zoomAt({ lo: 0x2500400, hi: 0x2500440 }, 0.5, 0.001))).toBe(MIN_SPAN);
    const top = clampRange({ lo: SPACE - 16, hi: SPACE + 240 });
    expect(top).toEqual({ lo: SPACE - 256, hi: SPACE });
  });

  test('a flight starts and ends at its ranges with an even pace', () => {
    const b = { lo: 0x4020000, hi: 0x4020200 };
    expect(flight(WHOLE, b, 0)).toEqual(WHOLE);
    const end = flight(WHOLE, b, 1);
    expect(end.lo).toBeCloseTo(b.lo, 0);
    expect(span(end)).toBeCloseTo(512, 3);
    const r = [0.25, 0.5, 0.75].map((t) => span(flight(WHOLE, b, t)));
    expect(r[0]! / r[1]!).toBeCloseTo(r[1]! / r[2]!, 6);
    // Every range on the way holds the target.
    for (const t of [0.2, 0.5, 0.9]) {
      const m = flight(WHOLE, b, t);
      expect(m.lo).toBeLessThanOrEqual(b.lo);
      expect(m.hi).toBeGreaterThanOrEqual(b.hi);
    }
  });

  test('ticks are round and never closer than asked', () => {
    const t = ticks({ lo: 0x2000000, hi: 0x2100000 }, 500, 40);
    expect(t[0]! % (t[1]! - t[0]!)).toBe(0);
    expect(((t[1]! - t[0]!) / 0x100000) * 500).toBeGreaterThanOrEqual(40);
    expect(address(0x2500400)).toBe('0250 0400');
    expect(address(0xe000e000)).toBe('E000 E000');
  });
});

describe('labels', () => {
  test('keep their order and distance and stay inside', () => {
    const items = [5, 6, 7, 300, 301, 590].map((y) => ({ y, rank: 0 }));
    const p = placeLabels(items, 600, 14);
    expect(p.map((q) => q.index)).toEqual([0, 1, 2, 3, 4, 5]);
    for (let i = 1; i < p.length; i++) expect(p[i]!.row - p[i - 1]!.row).toBeGreaterThanOrEqual(14 - 1e-9);
    expect(p[0]!.row).toBeGreaterThanOrEqual(7);
    expect(p.at(-1)!.row).toBeLessThanOrEqual(593);
    // The pair moves apart about its own middle.
    expect((p[3]!.row + p[4]!.row) / 2).toBeCloseTo(300.5, 6);
  });

  test('drop the lowest ranks when there is no room', () => {
    const items = [1, 2, 3, 4].map((y, i) => ({ y, rank: i === 2 ? 9 : i }));
    expect(placeLabels(items, 30, 14).map((p) => p.index)).toEqual([2, 3]);
  });
});
