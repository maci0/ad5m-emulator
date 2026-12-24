// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import type { DepositionBatch, TwinBackend, TwinSnapshot } from '../twin/backend';
import { Timeline, type TimedRecords } from './timeline';

/** Only what Timeline reads. */
function fakeTwin() {
  let deliver: (b: DepositionBatch) => void = () => {};
  const state = { vtimeNs: 0n, timeRatio: 1, pos: [0, 0, 0], motorSteps: [0, 0, 0, 0], filamentMm: 0 };
  const twin = {
    snapshot: () => ({ ...state }) as unknown as TwinSnapshot,
    onDeposition: (fn: typeof deliver) => {
      deliver = fn;
      return () => {};
    },
  } as unknown as TwinBackend;
  const add = (x: number) => deliver({ count: 1, f32: new Float32Array([x, 0, 0.2, 1, 0.01, 200]), meta: new Uint32Array([1]) });
  return { twin, state, add };
}

describe('Timeline.reset', () => {
  test('drops records not drawn yet and clears the plastic', () => {
    const { twin, state, add } = fakeTwin();
    const line = new Timeline(twin);
    const got: TimedRecords[] = [];
    let cleared = 0;
    line.onRecords = (r) => got.push(r);
    line.onReset = () => cleared++;
    state.vtimeNs = 1_000_000_000n;
    line.tick(0.016);
    add(1);
    expect(line.latest).not.toBeNull();
    line.reset();
    // A printer that takes the place of a print is not hot.
    expect(line.latest).toBeNull();
    add(2);
    state.vtimeNs = 5_000_000_000n;
    line.tick(0.016);
    expect(cleared).toBe(1);
    expect(got.map((r) => r.f32[0])).toEqual([2]);
    expect(got[0]!.tEnd[0]).toBeCloseTo(5, 6);
  });

  test('a rewind clears and keeps the records of the new place', () => {
    const { twin, state, add } = fakeTwin();
    const line = new Timeline(twin);
    const got: number[] = [];
    line.onRecords = (r) => got.push(r.f32[0]!);
    state.vtimeNs = 9_000_000_000n;
    line.tick(0.016);
    line.reset();
    add(3);
    state.vtimeNs = 2_000_000_000n;
    line.tick(0.016);
    expect(got).toEqual([3]);
    expect(line.now).toBeLessThanOrEqual(2);
  });
});

test('after a long gap, as in a hidden tab, one call shows the newest state with all plastic', () => {
  const { twin, state, add } = fakeTwin();
  const line = new Timeline(twin);
  const got: number[] = [];
  line.onRecords = (r) => got.push(...Array.from({ length: r.count }, (_, i) => r.f32[i * 6]!));
  state.vtimeNs = 1_000_000_000n;
  line.tick(0.016);
  for (let x = 1; x <= 50; x++) add(x);
  state.vtimeNs = 61_000_000_000n;
  state.pos = [50, 0, 0.2];
  line.tick(60);
  expect(got).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  expect(line.now).toBeGreaterThan(60.7);
  expect(line.pose[0]).toBeGreaterThan(20);
});
