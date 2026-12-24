import { expect, test } from 'bun:test';
import { DIMS } from './dims';
import { NODES, Strand, STUB, Unrolling, winding } from './strand';
import { THICK, TURNS } from './turns';

/** Feed at `v` mm/s for `s` seconds; returns the least and most the spool gave per step. */
function run(u: Unrolling, from: number, v: number, s: number, fps = 60): [fed: number, least: number, most: number] {
  let [least, most] = [Infinity, -Infinity];
  let fed = from;
  for (let i = 0; i < Math.round(s * fps); i++) {
    const before = u.out;
    u.update((fed += v / fps), true, 1 / fps);
    least = Math.min(least, u.out - before);
    most = Math.max(most, u.out - before);
  }
  return [fed, least, most];
}

test('the spool turns so that its rim moves with the strand', () => {
  const s = new Strand();
  for (const out of [0, 500, 20_000]) {
    const a = winding(out);
    const b = winding(out + 1);
    expect(s.solve(150, a.radius, a.lay)).toBe(true);
    // Turned to the left by the angle, the rim at the leaving point (right of the axis) moves up.
    const rim = (b.angle - a.angle) * a.radius;
    expect(rim).toBeCloseTo(1, 6);
    expect(Math.sign(rim)).toBe(Math.sign(s.p[4]! - s.p[1]!));
  }
});

test('the leaving point moves on with every turn and turns round at the flange without a jump', () => {
  const inner = DIMS.spool.width / 2 - 2;
  let last = winding(0);
  let turned = 0;
  for (let out = 5; out < 60_000; out += 5) {
    const w = winding(out);
    const turn = (w.angle - last.angle) / (2 * Math.PI);
    expect(turn).toBeGreaterThan(0);
    // At most the way over two turns and into the groove, laid within an eighth of a turn.
    expect(Math.abs(w.lay - last.lay)).toBeLessThanOrEqual(turn * 60 + 1e-9);
    // Also from layer to layer.
    expect(Math.abs(w.radius + w.lift - last.radius - last.lift)).toBeLessThan(0.5);
    expect(Math.abs(w.lay) + THICK / 2).toBeLessThanOrEqual(inner);
    if (w.side !== last.side) {
      turned++;
      expect(Math.abs(w.lay)).toBeGreaterThan(inner - 2);
      expect(last.radius - w.radius).toBeCloseTo(1.516, 2);
    }
    expect(w.left).toBeLessThanOrEqual(TURNS);
    last = w;
  }
  // Half a layer and three whole ones of 31 turns are 57.6 m.
  expect(turned).toBe(4);
});

test('what left the spool is what was fed plus the free strand', () => {
  const u = new Unrolling();
  let [fed] = run(u, 0, 10, 60);
  const free = u.length;
  const out = u.out;
  [fed] = run(u, fed, 10, 60);
  expect(u.out - out).toBeCloseTo(600 + u.length - free, 6);
  expect(u.length).toBeGreaterThan(130);
});

test('a retraction makes slack and does not turn the spool back; the next feed takes it up first', () => {
  const u = new Unrolling();
  let [fed] = run(u, 0, 8, 10);
  [fed] = run(u, fed, 0, 5);
  const { out, slack } = u;
  let least: number;
  let most: number;
  [fed, least, most] = run(u, fed, -40, 0.1);
  expect([least, most]).toEqual([0, 0]);
  expect(u.slack).toBeCloseTo(slack + 4, 2);
  [fed, least, most] = run(u, fed, 40, 0.09);
  expect([least, most]).toEqual([0, 0]);
  expect(u.out).toBe(out);
  [, , most] = run(u, fed, 8, 2);
  expect(most).toBeGreaterThan(0.1);
});

test('the spool starts and stops softly and never swings back', () => {
  const u = new Unrolling();
  let [fed] = run(u, 0, 0, 3);
  let speed = 0;
  let before = u.out;
  for (let i = 0; i < 300; i++) {
    u.update((fed += i < 120 ? 10 / 60 : 0), true, 1 / 60);
    const now = u.out - before;
    before = u.out;
    expect(now).toBeGreaterThanOrEqual(0);
    // Less than a tenth of the feed more or less from one picture to the next.
    expect(Math.abs(now - speed)).toBeLessThan(0.1 * (10 / 60) + 1e-3);
    speed = now;
  }
});

test('the picture rate does not matter, nor how fast time runs', () => {
  const at = (fps: number, v: number) => {
    const u = new Unrolling();
    run(u, 0, v, 6, fps);
    return u.out;
  };
  for (const v of [5, 60, 500]) for (const fps of [2, 10, 144]) expect(Math.abs(at(fps, v) - at(60, v))).toBeLessThan(5);
});

test('after a jump to another state the strand hangs at rest', () => {
  const u = new Unrolling();
  run(u, 0, 5, 3);
  for (const fed of [40_000, 12, 90_000, 0]) {
    u.update(fed, true, 0);
    expect(u.slack).toBeGreaterThan(0.3);
    expect(u.slack).toBeLessThan(6);
  }
});

test('taken out, the strand is wound back to a short end, and put in again it hangs as before', () => {
  const u = new Unrolling();
  run(u, 0, 5, 3);
  run(u, 15, 0, 3);
  const { angle } = u.wound;
  for (let i = 0; i < 600; i++) u.update(15, false, 1 / 60);
  expect(Math.abs(u.shown - STUB)).toBeLessThan(6);
  expect(u.wound.angle).toBeLessThan(angle - 0.8);
  for (let i = 0; i < 600; i++) u.update(15, true, 1 / 60);
  expect(u.wound.angle).toBeCloseTo(angle, 3);
});

/** Every state that can be reached: length, evenness, distance to the parts around. */
test('the strand has its length, bends gently and touches nothing', () => {
  const s = new Strand();
  const u = new Unrolling();
  const { r, width, wind } = DIMS.spool;
  let sharpest = Infinity;
  for (const from of [0, 8_000, 9_500, 20_000, 60_000])
    for (const slack of [0.5, 1, 2, 5, 9, 20, 45]) {
      const w = winding(from);
      u.update(from, true, 0);
      const length = u.length - u.slack + slack;
      expect(s.solve(length, w.radius, w.lay)).toBe(true);
      let sum = 0;
      for (let i = 0; i < NODES; i++) {
        const [x, y, z] = [s.p[3 * i]!, s.p[3 * i + 1]!, s.p[3 * i + 2]!];
        // Outside of the winding, and between the flanges while below their rim.
        expect(Math.hypot(x, y)).toBeGreaterThan(w.radius - 0.35);
        if (Math.hypot(x, y) < r + 1) expect(Math.abs(z)).toBeLessThan(width / 2 - 2 - THICK / 2 + 0.01);
        expect(x).toBeLessThan(wind + 60);
        if (i === 0) continue;
        const d = [0, 1, 2].map((k) => s.p[3 * i + k]! - s.p[3 * i - 3 + k]!);
        sum += Math.hypot(...d);
        if (i > 1) {
          const e = [0, 1, 2].map((k) => s.p[3 * i - 3 + k]! - s.p[3 * i - 6 + k]!);
          const dot = d.reduce((n, v, k) => n + v * e[k]!, 0) / Math.hypot(...d) / Math.hypot(...e);
          sharpest = Math.min(sharpest, Math.hypot(...d) / Math.acos(Math.min(1, dot)));
        }
      }
      expect(Math.abs(sum - length)).toBeLessThan(1);
    }
  // Radius of the sharpest bend, mm: PLA of this size bears it.
  expect(sharpest).toBeGreaterThan(22);
});

test('a shape does not depend on the one before, and small steps change it little', () => {
  const warm = new Strand();
  const { radius, lay } = winding(0);
  let last: number[] = [];
  for (let l = 143; l < 185; l += 0.25) {
    expect(warm.solve(l, radius, lay)).toBe(true);
    const cold = new Strand();
    expect(cold.solve(l, radius, lay)).toBe(true);
    for (let i = 0; i < 3 * NODES; i++) expect(Math.abs(cold.p[i]! - warm.p[i]!)).toBeLessThan(0.05);
    if (last.length) expect(Math.max(...last.map((v, i) => Math.abs(v - warm.p[i]!)))).toBeLessThan(3);
    last = [...warm.p];
  }
});
