import { expect, test } from 'bun:test';
import { DIMS } from './dims';
import { core, layerGeometry } from './spool';
import { OUTER, winding } from './strand';
import { AROUND_ENDS, EDGE, ends, layerOf, LEVELS, THICK, toneAt, tones, TURNS } from './turns';

const PAIRS = [0, 1].flatMap((n) => Array.from({ length: (TURNS - 1) * 64 }, (_, i) => [n, i / 64] as const));

test('turns lie side by side: no strand goes through another, none leaves the flanges', () => {
  let widest = 0;
  for (const [n, t] of PAIRS) {
    const l = layerOf(n);
    const [a, b] = [l.at(t), l.at(t + 1)];
    expect(a.at).toBeGreaterThanOrEqual(-0.03);
    expect(a.at).toBeLessThanOrEqual(2 * EDGE + 0.03);
    // Pressed into each other by no more than cannot be seen, 0.35 mm.
    expect(Math.hypot(b.at - a.at, b.lift - a.lift)).toBeGreaterThan(THICK - 0.35);
    widest = Math.max(widest, b.at - a.at);
  }
  expect(EDGE + THICK / 2).toBeLessThan(DIMS.spool.width / 2 - 2);
  // Not a grid: somewhere the layer below looks through.
  expect(widest).toBeGreaterThan(THICK + 0.3);
});

test('each layer has one turn that crosses over its neighbours without going through them', () => {
  for (const n of [0, 1]) {
    const l = layerOf(n);
    const { from, to } = l.loose;
    let high = 0;
    for (let t = from; t < to; t += 0.004) {
      const a = l.at(t);
      high = Math.max(high, a.lift);
      for (const before of [1, 2, 3]) {
        const b = l.at(t - before);
        expect(Math.hypot(a.at - b.at, a.lift - b.lift)).toBeGreaterThan(THICK - 0.45);
      }
    }
    expect(high).toBeGreaterThan(1.4);
  }
});

test('the strand goes on where the drawn layer ends', () => {
  for (const n of [0, 1]) {
    const p = layerGeometry(n).getAttribute('position');
    const over = p.count / (TURNS * 128 + 1);
    for (const row of [128 * 3, 128 * 17 + 40, 128 * 30]) {
      // Middle between the outermost corners of the row, less the radius.
      const [i, j] = [row * over + over / 2 - 1, row * over + over / 2];
      const at = layerOf(n).at(row / 128);
      expect((p.getZ(i) + p.getZ(j)) / 2).toBeCloseTo(EDGE - at.at, 3);
      expect(Math.hypot(p.getX(i), p.getY(i))).toBeCloseTo(OUTER + at.lift + (THICK / 2) * Math.cos(Math.PI * 0.11), 3);
    }
  }
  const w = winding(0);
  expect(w.lay).toBeCloseTo(EDGE - layerOf(0).at(TURNS / 2).at, 9);
});

test('the faces beside the flanges close after one turn', () => {
  const px = ends();
  for (let row = 0; row < 2 * LEVELS; row++) {
    const at = (i: number) => px[4 * (row * AROUND_ENDS + i)]!;
    expect(Math.abs(at(0) - at(AROUND_ENDS - 1))).toBeLessThan(32);
  }
});

test('what lies below has corners between the flanges, where its shade is worked out', () => {
  const z = core().getAttribute('position');
  let middle = Infinity;
  for (let i = 0; i < z.count; i++) middle = Math.min(middle, Math.abs(z.getZ(i)));
  // With corners at the ends alone it was dark all over, and thin gaps were rows of dots.
  expect(middle).toBeLessThan(4);
});

test('turns differ in tone, evenly enough to be seen where single turns are not', () => {
  for (const kind of [0, 1]) {
    const all = tones(kind);
    let [low, high, step] = [Infinity, -Infinity, 0];
    all.forEach((v, i) => {
      [low, high] = [Math.min(low, v), Math.max(high, v)];
      const next = all[i + 128];
      if (next !== undefined) step = Math.max(step, Math.abs(next - v));
    });
    expect(high - low).toBeGreaterThan(0.12);
    expect(low).toBeGreaterThan(0.6);
    // From one turn to the next less than half of all: no stripes as fine as the turns.
    expect(step).toBeLessThan((high - low) / 2);
    // What lies below has the tone of the turn above it.
    const at = layerOf(kind).at(12.25).at;
    expect(toneAt(kind, 0.25, at)).toBe(all[12 * 128 + 32]!);
  }
});
