// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { Vector3 } from 'three';
import type { TwinSnapshot } from '../twin/backend';
import { Ad5mInput } from '../twin/layout.gen';
import { FAN_NAMES } from './voices';
import { heard, state, Watch } from './watch';

const at = (s: number, more: Partial<TwinSnapshot>): TwinSnapshot => ({
  vtimeNs: BigInt(Math.round(s * 1e9)), buzzerHz: 0, servoDeg: 115, weightG: 0, inputs: 0,
  motorCurrentA: [0.9, 0.9, 0.6, 0.8], motorEnabled: 0b0111, motorStalled: 0, motorStepHz: [4000, 0, 0, 0],
  fan: { part: 0.5, heatbreak: 1, chamber: 0, internal: 0, external: 0, pcb: 0 }, ...more,
}) as TwinSnapshot;

test('what was so before is not heard, what changes is, at its machine time', () => {
  const w = new Watch();
  expect(w.look(at(1, { servoDeg: 165, weightG: 80 }))).toEqual([]);
  expect(w.look(at(2, { servoDeg: 165, weightG: 80 }))).toEqual([]);
  expect(w.look(at(3, { weightG: 0 }))).toEqual([{ at: 3, kind: 'servo', degrees: -50 }]);
  expect(w.look(at(4, { weightG: 70, buzzerHz: 3520 }))).toEqual([{ at: 4, kind: 'buzzer', hz: 3520 }, { at: 4, kind: 'touch', grams: 70 }]);
  // The weight falls below the threshold for a moment, still on the plate.
  expect(w.look(at(5, { weightG: 20, buzzerHz: 0 }))).toEqual([{ at: 5, kind: 'buzzer', hz: 0 }]);
  expect(w.look(at(6, { weightG: 60 }))).toEqual([]);
});

test('a motor without current is silent, one that slips is told, the supply runs with the mains', () => {
  const s = state(at(1, { motorStalled: 1 }));
  expect(s.amps).toEqual([0.9, 0.9, 0.6, 0]);
  expect(s.slip).toEqual([250, 0, 0, 0]);
  expect(s.duty[FAN_NAMES.indexOf('part')]).toBe(0.5);
  expect(s.duty[FAN_NAMES.indexOf('supply')]).toBe(1);
  expect(s.closed).toBe(0);
  const off = state(at(1, { inputs: Ad5mInput.AD5M_IN_SWITCHED_OFF | Ad5mInput.AD5M_IN_DOOR_CLOSED }));
  expect(off.duty[FAN_NAMES.indexOf('supply')]).toBe(0);
  expect(off.closed).toBe(0.5);
});

test('a part is heard from its side, and quieter from afar', () => {
  const ear = new Vector3(0, 0, 1);
  const right = new Vector3(1, 0, 0);
  const [l, r] = heard(new Vector3(0.4, 0, 0.6), ear, right);
  expect(r).toBeGreaterThan(l * 1.5);
  const [ml, mr] = heard(new Vector3(0, 0, 0.6), ear, right);
  expect(ml).toBeCloseTo(mr, 9);
  expect(ml).toBeCloseTo(1, 6);
  expect(heard(new Vector3(0, 0, -2), ear, right)[0]).toBeLessThan(0.3);
});
