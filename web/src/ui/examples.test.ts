// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { EXAMPLES, type Example, loadExample, nameOnStick } from '../disk/examples';
import type { StickFile } from '../disk/usb-stick';
import { Examples } from './examples';

const [quick, other] = EXAMPLES as [Example, Example, ...Example[]];

function page(load: typeof loadExample) {
  const put: string[] = [];
  const view = new Examples({ bring: async (files) => { put.push(...files.map((f) => f.name)); return true; }, failure: '' }, load);
  return { view, put };
}
const file = (e: Example): StickFile => ({ name: nameOnStick(e), data: new Blob(['G28']) });

test('one press brings the print to the stick, with a name that no own file has', async () => {
  const { view, put } = page(async (e) => file(e));
  expect(await view.choose(quick)).toBe(true);
  expect([put, view.step]).toEqual([['Snowflake-example.gcode'], null]);
  expect(new Set(EXAMPLES.map(nameOnStick)).size).toBe(EXAMPLES.length);
});

test('the last one that was pressed counts, also when it comes first', async () => {
  const waits = new Map<Example, { end: (f: StickFile) => void; signal: AbortSignal | undefined }>();
  const { view, put } = page((e, o) => new Promise((end) => { waits.set(e, { end, signal: o?.signal }); }));
  const [first, second] = [view.choose(quick), view.choose(other)];
  expect([waits.get(quick)?.signal?.aborted, waits.get(other)?.signal?.aborted, view.step?.of]).toEqual([true, false, other]);
  waits.get(other)?.end(file(other));
  waits.get(quick)?.end(file(quick));
  expect(await Promise.all([first, second])).toEqual([false, true]);
  expect([put, view.step]).toEqual([[nameOnStick(other)], null]);
});

test('why one did not come is told, and the next press tries again', async () => {
  let there = false;
  const { view, put } = page(async (e) => {
    if (!there) throw new Error('No network.');
    return file(e);
  });
  expect(await view.choose(quick)).toBe(false);
  expect([put, view.step]).toEqual([[], { of: quick, why: 'No network.' }]);
  there = true;
  expect(await view.choose(quick)).toBe(true);
  expect(view.step).toBeNull();
});

test('a stick that does not take it says why in its place, a question that was refused says nothing', async () => {
  for (const [failure, step] of [['No room.', { of: quick, why: 'No room.' }], ['', null]] as const) {
    const view = new Examples({ bring: async () => false, failure }, async (e) => file(e));
    expect([await view.choose(quick), view.step]).toEqual([false, step]);
  }
});
