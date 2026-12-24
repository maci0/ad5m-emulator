// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { fanLine, scaleFor } from './thermal'
import { Ad5mFault } from '../twin/layout.gen';;

test('the chart holds a nozzle whose heater is stuck on', () => {
  // The model of the printer comes to rest at 474 °C, without the heat sink fan at 500 °C (plant-thermal.c).
  for (const top of [25, 58, 230, 320, 405, 500]) {
    const [end, step] = scaleFor(top);
    expect(end).toBeGreaterThan(top);
    // Two to four lines with a number.
    expect(Math.ceil(end / step) - 1).toBeWithin(2, 5);
  }
});

test('the line of the fans names those that run', () => {
  const none = { part: 0, heatbreak: 0, chamber: 0, internal: 0, external: 0, pcb: 0 };
  expect(fanLine({ fan: none, faults: 0 })).toBe('Stopped');
  expect(fanLine({ fan: { ...none, part: 0.6, heatbreak: 1, external: 1 }, faults: 0 })).toBe('Heat sink, external 100 %; part 60 %');
  expect(fanLine({ fan: { ...none, heatbreak: 1 }, faults: Ad5mFault.AD5M_FAULT_FAN_HEATBREAK_DEAD })).toBe('Stopped');
});
