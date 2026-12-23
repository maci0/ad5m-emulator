// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { until } from './until';

/** Each sleep takes `late` ms, whatever was asked for. */
function clock(late: number) {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += Math.max(ms, late); } };
}

test('what has come while a hidden tab slept is seen, also past the limit', async () => {
  const c = clock(60_000);
  expect(await until(() => c.now() > 300, 10_000, 16, c)).toBe(true);
});

test('what does not come ends at the limit', async () => {
  const c = clock(0);
  expect(await until(() => false, 1000, 100, c)).toBe(false);
  expect(c.now()).toBe(1000);
});
