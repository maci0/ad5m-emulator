// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { BASES, type Run, compare, holds, median, order, parseRuns, random } from './rounds';

/** Rounds with 5 % scatter; `faster` is the factor of the candidate, `speed` that of the machine. */
function series(name: string, rounds: number, faster: number, speed = 1, seed = 3): Run[] {
  const next = random(seed);
  const noise = () => Math.exp((next() + next() + next() - 1.5) * 0.1);
  return Array.from({ length: rounds }, (_, round) => [...BASES, 'new'].map((n): Run => ({
    series: name, machine: name, settings: 's', point: 'print', round, name: n, build: n === 'new' ? 'b' : 'a',
    values: { cpu: speed * noise() * (n === 'new' ? faster : 1) },
  }))).flat();
}

test('the order is random, holds every build once and depends on seed and round only', () => {
  const names = ['a', 'b', 'c', 'd'];
  expect(order(names, 5, 3)).toEqual(order(names, 5, 3));
  const firsts = Array.from({ length: 400 }, (_, r) => order(names, 5, r));
  for (const o of firsts) expect([...o].sort()).toEqual(names);
  for (const n of names) expect(firsts.filter((o) => o[0] === n).length).toBeGreaterThan(70);
});

test('median', () => {
  expect(median([3, 1, 2])).toBe(2);
  expect(median([4, 1, 2, 3])).toBe(2.5);
  expect(() => median([])).toThrow('no values');
});

test('finds a change and gives its interval', () => {
  const r = compare(series('m', 40, 0.9), 'cpu');
  const [c] = r.changes;
  expect(r.rounds).toBe(40);
  expect(c!.both.change).toBeCloseTo(-0.1, 1);
  expect(c!.both.low).toBeLessThan(c!.both.change);
  expect(c!.both.high).toBeLessThan(0);
  expect(holds(c!, r)).toBe(true);
});

test('the same build seldom passes the rule', () => {
  let passed = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const r = compare(series('m', 12, 1, 1, seed), 'cpu');
    if (holds(r.changes[0]!, r)) passed++;
  }
  expect(passed).toBeLessThanOrEqual(5);
});

test('a few rounds never pass the rule', () => {
  const r = compare(series('m', 5, 0.5), 'cpu');
  expect(r.changes[0]!.both.high).toBeLessThan(-0.3);
  expect(holds(r.changes[0]!, r)).toBe(false);
});

test('joins machines of different speed', () => {
  const r = compare([...series('m', 20, 0.9), ...series('n', 20, 0.9, 3, 9)], 'cpu');
  expect(r.rounds).toBe(40);
  expect(r.changes[0]!.both.change).toBeCloseTo(-0.1, 1);
});

test('in pairs each build is compared with the base beside it', () => {
  const next = random(8);
  const runs = Array.from({ length: 12 }, (_, round) => ['base again', 'new'].flatMap((pair) => {
    // The machine changes by up to a half from pair to pair, the two runs of a pair only by 1 %.
    const speed = 1 + next() / 2;
    return ['base', pair].map((name): Run => ({
      series: 'p', machine: 'm', settings: 's', point: 'print', round, name, pair, build: name === 'new' ? 'b' : 'a',
      values: { cpu: speed * (1 + (next() - 0.5) / 100) * (name === 'new' ? 0.98 : 1) },
    }));
  })).flat();
  const r = compare(runs, 'cpu');
  expect([r.rounds, r.changes.length]).toEqual([12, 1]);
  expect(Math.abs(r.changes[0]!.both.change + 0.02)).toBeLessThan(0.005);
  expect(Math.abs(r.bases.change)).toBeLessThan(0.005);
  expect(holds(r.changes[0]!, r)).toBe(true);
  expect(compare(runs.slice(1), 'cpu')).toMatchObject({ rounds: 11, skipped: 1 });
  expect(() => compare([...runs, runs[0]!], 'cpu')).toThrow('twice');
});

test('leaves out a round that is not complete', () => {
  const r = compare(series('m', 12, 0.9).slice(0, -1), 'cpu');
  expect([r.rounds, r.skipped]).toEqual([11, 1]);
});

test('refuses what cannot be compared', () => {
  const runs = series('m', 3, 1);
  expect(() => compare(runs.map((r, i) => (i ? r : { ...r, settings: 'warm 60' })), 'cpu')).toThrow('different settings');
  expect(() => compare(runs.map((r, i) => (i ? r : { ...r, build: 'x' })), 'cpu')).toThrow('not the same build');
  expect(() => compare(runs.filter((r) => r.name !== BASES[1]), 'cpu')).toThrow('no runs of base again');
  expect(() => compare([...runs, runs[0]!], 'cpu')).toThrow('twice');
  expect(() => compare(runs, 'wall')).toThrow('no wall');
});

test('refuses runs from another saved machine', () => {
  const from = (runs: Run[], state: string) => runs.map((r) => ({ ...r, state }));
  const a = series('m', 3, 1);
  const b = series('n', 3, 1);
  expect(compare([...from(a, 'x'), ...from(b, 'y')], 'cpu').rounds).toBe(6);
  expect(() => compare([...from(a, 'x').slice(1), ...from(a.slice(0, 1), 'y')], 'cpu')).toThrow('different saved machines');
  expect(() => compare([...a, ...from(b, 'y')], 'cpu')).toThrow('only some runs');
});

test('names the line of a bad file', () => {
  const good = JSON.stringify(series('m', 1, 1)[0]);
  expect(parseRuns(`${good}\n\n`, 'f')).toHaveLength(1);
  expect(() => parseRuns(`${good}\n{"ser`, 'f')).toThrow('f:2');
  expect(() => parseRuns(good.replace(/"cpu":[^}]*/, '"cpu":0'), 'f')).toThrow('f:1: values');
});
