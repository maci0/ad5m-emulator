// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { HOLD_MS, OWN_MS, PowerButton } from './power';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a short click holds the button long enough for the controller to see it', async () => {
  const seen: boolean[] = [];
  const power = new PowerButton((down) => seen.push(down));
  const mouse = {};
  power.down(mouse);
  power.up(mouse);
  expect(seen).toEqual([true]);
  await wait(HOLD_MS + 60);
  expect(seen).toEqual([true, false]);
});

test('it is down for as long as anything holds it, and a second click joins the first', async () => {
  let now = 0;
  const seen: boolean[] = [];
  const power = new PowerButton((down) => seen.push(down), () => now);
  const [mouse, key] = [{}, {}];
  power.down(mouse);
  power.down(key);
  power.down(key);
  now = 5000;
  power.up(mouse);
  await wait(20);
  expect(seen).toEqual([true]);
  power.up(key);
  power.down(mouse);
  await wait(20);
  expect(seen).toEqual([true]);
  power.up(mouse);
  power.up(mouse);
  await wait(20);
  expect(seen).toEqual([true, false]);
});

test('a click lasts long enough on the clock of a printer that runs slowly or stands still, but not for ever', async () => {
  let [now, own] = [0, 1000];
  const seen: boolean[] = [];
  const power = new PowerButton((down) => seen.push(down), () => now, () => own);
  const mouse = {};
  power.down(mouse);
  power.up(mouse);
  now = HOLD_MS + 1;
  await wait(HOLD_MS + 100);
  // Down and up in one step of the emulator would be no press at all.
  expect(seen).toEqual([true]);
  own += OWN_MS;
  await wait(100);
  expect(seen).toEqual([true, false]);
  power.down(mouse);
  power.up(mouse);
  now += 60_000;
  await wait(HOLD_MS + 100);
  expect(seen).toEqual([true, false, true, false]);
});
