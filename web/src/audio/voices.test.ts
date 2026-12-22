// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { fan, headSpeed, motion, stepper } from './voices';

test('a stepper hums at one turn of its field per 64 counted steps', () => {
  // 100 mm/s along the diagonal of one motor: 8000 steps/s.
  expect(stepper(8000, 0.8, false).hz).toBe(125);
  expect(stepper(0, 0.8, false).gain).toBe(0);
  expect(stepper(8000, 0, false).gain).toBe(0);
  expect(stepper(8000, 0.8, true).gain).toBeGreaterThan(stepper(8000, 0.8, false).gain * 2);
});

test('a fan sings at its blade rate and is silent when it stands', () => {
  expect(fan(1, 6000, 7, 0.3).hz).toBe(700);
  expect(fan(0, 6000, 7, 0.3).gain).toBe(0);
  expect(fan(0.5, 6000, 7, 0.3).gain).toBeCloseTo(0.075, 6);
});

test('head speed from the step rates of a CoreXY', () => {
  // Along x both motors turn alike: 200 mm/s are 16000 steps/s each.
  expect(headSpeed(16000, 16000)).toBeCloseTo(200, 6);
  expect(motion(0).gain).toBe(0);
});
