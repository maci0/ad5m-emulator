// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { AXES, Moves, PIECE, speedIn, STEPS_PER_MM } from './moves';

/** Records as the machine writes them: ends in mm, rounded to the microsteps of A and B. */
function path(at: [x: number, y: number], moves: readonly (readonly [vx: number, vy: number, ms: number])[]) {
  const f32 = new Float32Array(moves.length * 6);
  let [x, y] = at;
  const grid = (v: number) => Math.round(v * 80) / 80;
  moves.forEach(([vx, vy, ms], i) => {
    x += (vx * ms) / 1000;
    y += (vy * ms) / 1000;
    const a = grid(x + y);
    const b = grid(x - y);
    f32.set([(a + b) / 2, (a - b) / 2, 0.2, 0, ms / 1000, 200], i * 6);
  });
  return { count: moves.length, f32 };
}

interface Piece { from: number; to: number; v: { begin: number; mean: number; end: number }[] }
function pieces(...all: Float64Array[]): Piece[] {
  const out: Piece[] = [];
  for (const p of all) {
    for (let i = 0; i < p.length; i += PIECE) {
      out.push({ from: p[i]!, to: p[i + 1]!, v: Array.from({ length: AXES }, (_, k) => ({ begin: p[i + 2 + k * 3]!, mean: p[i + 3 + k * 3]!, end: p[i + 4 + k * 3]! })) });
    }
  }
  return out;
}
const times = <T>(n: number, x: T): T[] => Array.from({ length: n }, () => x);

test('a steady move has a steady speed, without the grain of the microsteps', () => {
  const m = new Moves();
  m.add(path([0, 0], [[0, 0, 10]]), 10);
  // 56.6 mm/s along the diagonal: 45.3 microsteps of motor A in 10 ms.
  const all = pieces(m.add(path([0, 0], times(40, [40, 40, 10] as const)), 10.4));
  const steady = all.slice(6, -1).map((p) => p.v[0]!.mean);
  expect(steady.length).toBeGreaterThan(25);
  for (const v of steady) expect(Math.abs(v / (80 * STEPS_PER_MM[0]) - 1)).toBeLessThan(0.01);
  // Motor B stands.
  expect(all.every((p) => p.v[1]!.mean === 0)).toBe(true);
});

test('a motor that turns round passes through a standstill, the other does not', () => {
  const m = new Moves();
  m.add(path([0, 0], [[0, 0, 10]]), 5);
  // Along x, then along y: A goes on, B turns round.
  const all = pieces(m.add(path([0, 0], [[100, 0, 10], [100, 0, 10], [0, 100, 10], [0, 100, 10]]), 5.04));
  const corner = all.find((p) => p.v[1]!.mean > 0 && p.v[1]!.end === 0)!;
  expect(corner.v[0]!.end).toBeCloseTo(500, 0);
  const after = all[all.indexOf(corner) + 1]!;
  expect(after.from).toBeCloseTo(corner.to, 9);
  expect(after.v[1]!.begin).toBe(0);
  expect(after.v[1]!.mean).toBeCloseTo(-500, 0);
});

test('at an end stop the motor stops from its full speed, at the end of a print move it slows down', () => {
  const stop = new Moves();
  stop.add(path([0, 0], [[0, 0, 10]]), 5);
  // 50 mm/s, and the last record stands for half of its time.
  const homing = pieces(stop.add(path([0, 0], [...times(10, [50, 0, 10] as const), [25, 0, 10]]), 5.11), stop.add(null, 5.2));
  const last = homing.at(-1)!;
  expect(last.v[0]!.end).toBeCloseTo(250, 0);
  expect(last.to - last.from).toBeCloseTo(0.005, 3);

  const slow = new Moves();
  slow.add(path([0, 0], [[0, 0, 10]]), 5);
  const move = pieces(slow.add(path([0, 0], [[300, 0, 10], [300, 0, 10], [200, 0, 10], [70, 0, 10]]), 5.04), slow.add(null, 5.2));
  expect(move.at(-1)!.v[0]!.end).toBe(0);
});

test('batches that come late or early are one motion; a rest between them is a rest', () => {
  const m = new Moves();
  m.add(path([0, 0], [[0, 0, 10]]), 5);
  // The state is read 1 to 9 ms after the newest record ended.
  const late = [0.001, 0.008, 0.004, 0.009, 0.002];
  const all: Float64Array[] = [];
  late.forEach((by, i) => all.push(m.add(path([i * 3, 0], times(3, [100, 0, 10] as const)), 5 + 0.03 * (i + 1) + by)));
  const going = pieces(...all);
  for (let i = 1; i < going.length; i++) {
    expect(going[i]!.from).toBeCloseTo(going[i - 1]!.to, 9);
    if (i > 1) expect(going[i]!.v[0]!.begin).toBeCloseTo(500, 0);
  }
  const stop = pieces(m.add(null, 5.3));
  const next = pieces(m.add(path([15, 0], [[100, 0, 10]]), 5.5), m.add(null, 5.6));
  expect(next[0]!.from - stop.at(-1)!.to).toBeGreaterThan(0.2);
  expect(next[0]!.v[0]!.begin).toBe(0);
});

test('after a jump only the newest second of the past is motion', () => {
  const m = new Moves();
  const got = m.add(path([0, 0], times(5000, [100, 0, 10] as const)), 100);
  expect(got.length / PIECE).toBeLessThan(102);
  expect(got[0]!).toBeGreaterThan(98.9);
});

test('inside a piece the speed joins both ends and has the right mean', () => {
  let sum = 0;
  for (let i = 0; i < 1000; i++) sum += speedIn(100, 180, 300, (i + 0.5) / 1000) / 1000;
  expect(speedIn(100, 180, 300, 0)).toBeCloseTo(100, 6);
  expect(speedIn(100, 180, 300, 1)).toBeCloseTo(300, 6);
  expect(sum).toBeCloseTo(180, 0);
});
