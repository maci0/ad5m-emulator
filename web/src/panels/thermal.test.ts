// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { scaleFor } from './thermal';

test('the chart holds a nozzle whose heater is stuck on', () => {
  // The model of the printer comes to rest at 474 °C, without the heat sink fan at 500 °C (plant-thermal.c).
  for (const top of [25, 58, 230, 320, 405, 500]) {
    const [end, step] = scaleFor(top);
    expect(end).toBeGreaterThan(top);
    // Two to four lines with a number.
    expect(Math.ceil(end / step) - 1).toBeWithin(2, 5);
  }
});
