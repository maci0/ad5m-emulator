// The clock of the Cortex-A7 cores sets how long an instruction takes: at
// 1008 MHz what -icount says, at another clock a part or a multiple of it, as
// the PLL in the CCU says. Skipped without the emulator (AD5M_QEMU). The save
// needs a QEMU with the loader device, as build-native.sh makes it; the release
// build has none, so it is expected to skip there.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { RATE } from './guests.ts';
import { available, Bench, wait, withLoader } from './machine.ts';

/** MHz, in the order of rate.S. */
const CLOCKS = [1008, 1104, 1152, 1200, 1248, 1296, 1344, 1392, 288, 1008];
const INSTRUCTIONS = 40_000_001;
/** What rate.S writes for each clock: a number and a space. */
const WIDTH = 9;

let bench: Bench;
beforeEach(() => {
  bench = new Bench();
});
afterEach(() => bench.end());

test.skipIf(!available)('time follows the clock', async () => {
  const run = await bench.start('rate', ['-kernel', bench.file('rate', RATE)]);
  await wait('all clocks', () => run.text().length === WIDTH * CLOCKS.length);
  const ticks = run.text().trim().split(/\s+/).map((word) => Number.parseInt(word, 16));
  expect(ticks).toHaveLength(CLOCKS.length);
  // 24 ticks in 1000 ns; the reads around the loop are the slack.
  ticks.forEach((got, i) => expect(Math.abs(got - (((INSTRUCTIONS * 1008) / CLOCKS[i]!) * 24) / 1000), `${CLOCKS[i]} MHz`).toBeLessThanOrEqual(2));
}, 120_000);

withLoader('a save at another clock keeps the rate and the rest of a division', async () => {
  const load = bench.loader('rate', RATE);
  const whole = await bench.start('whole', load);
  const first = await bench.start('first', load);
  // In the loop at 1104 MHz, which leaves a rest at nearly every stop.
  await wait('the first clock', () => first.text().length >= WIDTH);
  const state = await first.save(join(bench.dir, 'state'));
  const before = first.text();
  expect(before.length, 'saved too late').toBeLessThan(WIDTH * CLOCKS.length);
  const second = await bench.start('second', ['-incoming', state]);
  await second.loaded();
  await second.qmp.call('cont');
  await wait('all clocks', () => [whole.text().length, before.length + second.text().length].every((n) => n === WIDTH * CLOCKS.length));
  expect(before + second.text()).toBe(whole.text());
}, 180_000);
