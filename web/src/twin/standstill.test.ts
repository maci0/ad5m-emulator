// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { LOOK_MS, Standstill, STANDS_MS } from './standstill';

/** Looks with a clock of its own. */
function watch() {
  const s = new Standstill();
  const at = { now: 1000, visible: true, due: true, signs: 'a' };
  return {
    at,
    /** Looks for so long. Returns after how many ms it stood, or null. */
    look(ms: number, each = LOOK_MS): number | null {
      let stood: number | null = null;
      for (let t = 0; t < ms; t += each) {
        at.now += each;
        if (s.look({ ...at })) stood ??= t + each;
      }
      return stood;
    },
    stands: () => s.look({ ...at }),
  };
}

test('nothing moves: it stands after the limit, and no more once something moves', () => {
  const w = watch();
  w.stands();
  expect(w.look(STANDS_MS * 2)).toBe(STANDS_MS);
  expect(w.stands()).toBe(true);
  w.at.signs = 'b';
  expect(w.look(STANDS_MS - LOOK_MS)).toBe(null);
  expect(w.look(LOOK_MS * 2)).not.toBe(null);
});

test('one movement within the limit is enough, for any time', () => {
  const w = watch();
  for (let n = 0; n < 20; n++) {
    w.at.signs = String(n);
    expect(w.look(STANDS_MS)).toBe(null);
  }
});

test('a hidden page counts nothing, however often or rarely its timers run', () => {
  const w = watch();
  w.at.visible = false;
  expect(w.look(3_600_000)).toBe(null);
  expect(w.look(3_600_000, 60_000)).toBe(null);
  w.at.visible = true;
  // The time before this look was a hidden one.
  w.at.now += 60_000;
  expect(w.stands()).toBe(false);
  expect(w.look(STANDS_MS * 2)).toBe(STANDS_MS);
  // The message stays while nobody looks.
  w.at.visible = false;
  expect(w.look(5000)).toBe(LOOK_MS);
});

test('a computer that slept, or a page that was held, counts one look', () => {
  const w = watch();
  w.stands();
  expect(w.look(STANDS_MS / 2)).toBe(null);
  w.at.now += 8 * 3_600_000;
  expect(w.stands()).toBe(false);
  expect(w.look(STANDS_MS / 4)).toBe(null);
});

test('a paused machine, or one that waits for the page, does not stand', () => {
  const w = watch();
  w.at.due = false;
  expect(w.look(3_600_000)).toBe(null);
  w.at.due = true;
  expect(w.look(STANDS_MS * 2)).toBe(STANDS_MS);
});
