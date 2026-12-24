// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import type { TwinSnapshot } from '../twin/backend';
import { Ad5mFault, Ad5mInput } from '../twin/layout.gen';
import { alertsOf, Telling, wrong } from './alerts';

const state = (faults: number, hotend = 200, inputs: number = Ad5mInput.AD5M_IN_FILAMENT) =>
  ({ faults, inputs, motorStalled: 0, temp: { hotend, bed: 60, chamber: 30, ambient: 22 } }) as unknown as TwinSnapshot;

test('nothing is said while nothing is wrong', () => expect(alertsOf(state(0), true)).toEqual([]));

test('every fault bit has a line', () => {
  for (const bit of Object.values(Ad5mFault).map(Number).filter((b) => b > 0)) expect(alertsOf(state(bit), true)).toHaveLength(1);
});

test('the early glow is explained only while it is drawn', () => {
  const on = Ad5mFault.AD5M_FAULT_HEATER_HOTEND_STUCK_ON;
  expect(alertsOf(state(on, 250), true)).toHaveLength(1);
  expect(alertsOf(state(on, 320), true)[1]).toContain('metal glows from about 500 °C');
});

test('a simulated print does not stop for a clog or missing filament, and the page says so', () => {
  const clog = Ad5mFault.AD5M_FAULT_NOZZLE_CLOG;
  expect(alertsOf(state(clog, 200, 0), false)).toEqual(['Nozzle clogged.', 'No filament at the sensor.']);
  for (const line of alertsOf(state(clog, 200, 0), true)) expect(line).toEndWith('The simulated run prints on regardless.');
});

test('a simulated head moves on with a blocked axis and a cut cable, and the page says so', () => {
  for (const bit of [Ad5mFault.AD5M_FAULT_AXIS_BLOCKED, Ad5mFault.AD5M_FAULT_EBOARD_UART_CUT]) {
    expect(alertsOf(state(bit), true)[0]).toEndWith('The simulated run prints on regardless.');
    expect(alertsOf(state(bit), false)[0]).not.toContain('simulated');
  }
});

test('a loose sensor gives the real temperature, which the firmware does not see', () => {
  expect(alertsOf(state(1 << 11, 410), false)[0]).toContain('the nozzle is at 410 °C');
  expect(alertsOf(state(1 << 12), false)[0]).toContain('the bed is at 60 °C');
});

test('the status line follows a new step and a fault, not each step of a drag', () => {
  const line = new Telling();
  const told: number[] = [];
  const step = (now: number) => (now < 5000 ? 'Power on' : now < 6000 ? `drag ${now}` : 'Done');
  for (let now = 0; now <= 50_000; now += 250) if (line.due(now, step(now), wrong(state(now < 12_000 ? 0 : 1)))) told.push(now);
  expect(told).toEqual([1000, 7000, 12_000, 42_000]);
});

test('filament that is gone or back is told at once', () => {
  const line = new Telling();
  const told: number[] = [];
  for (let now = 0; now <= 20_000; now += 250) if (line.due(now, 'Running', wrong(state(0, 200, now >= 8000 && now < 14_000 ? 0 : Ad5mInput.AD5M_IN_FILAMENT)))) told.push(now);
  expect(told).toEqual([1000, 8000, 14_000]);
});
