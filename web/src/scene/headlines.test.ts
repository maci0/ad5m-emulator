// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { SyntheticBackend } from '../twin/synthetic';
import { demoGcode } from './demo-gcode';
import { DIMS, KY } from './dims';
import { HeadLines } from './headlines';

const C = DIMS.chain;
const STEP = 5;
const SPAN = 110;
/** Drawn radii of tube and cable, mm. */
const TUBE_R = 2;
const CABLE_R = 2.6;
/** Inner faces of the enclosure: sides, upper rear wall, top plate, lid glass. */
const ROOM = { side: 187, rear: 147, plate: 420, glass: 448.6 };
/** Outline of the strap about its screw, along and across the chain's end. */
const STRAP = [[-23.5, 8.2], [2.6, 5.2], [5, -1.5], [0.6, -7.2], [-19.7, -11.6], [-24.6, -7.6]] as const;
const START = Math.PI + (C.anchorTurn * Math.PI) / 180;
/** First tube control point outside the chain. */
const FREE = 4 + C.tubeExit;

interface Shape {
  x: number;
  y: number;
  bracket: number;
  joints: Float64Array;
  tube: Float64Array;
  cable: Float64Array;
}

let lines: HeadLines;
const grid = new Map<string, Shape>();

function shape(x: number, y: number, h = lines): Shape {
  h.solve(x, y);
  return { x, y, bracket: h.bracket, joints: h.joints.slice(), tube: h.tubeLine.slice(), cable: h.cableLine.slice() };
}

/** Largest move of any point between two shapes. */
function moved(a: Float64Array, b: Float64Array, dim: number): number {
  let m = 0;
  for (let i = 0; i < a.length; i += dim) {
    let d = 0;
    for (let k = 0; k < dim; k++) d += (a[i + k]! - b[i + k]!) ** 2;
    m = Math.max(m, d);
  }
  return Math.sqrt(m);
}

const moves = (a: Shape, b: Shape): [number, number, number] => [moved(a.joints, b.joints, 2), moved(a.tube, b.tube, 3), moved(a.cable, b.cable, 3)];

/** Plan distance from a point to link b. */
function toLink(px: number, py: number, q: Float64Array, b: number): number {
  const ax = q[2 * b]!;
  const ay = q[2 * b + 1]!;
  const ux = q[2 * b + 2]! - ax;
  const uy = q[2 * b + 3]! - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * ux + (py - ay) * uy) / (ux * ux + uy * uy)));
  return Math.hypot(px - ax - t * ux, py - ay - t * uy);
}

/** Smallest value seen under each name, with the head position it was seen at. */
class Least {
  private readonly seen = new Map<string, [number, string]>();

  add(name: string, v: number, g: Shape): void {
    const old = this.seen.get(name);
    if (!old || v < old[0]) this.seen.set(name, [v, `head at ${g.x}, ${g.y}`]);
  }

  /** Every name must stay above its limit. */
  check(limits: Record<string, number>): void {
    expect([...this.seen.keys()].sort()).toEqual(Object.keys(limits).sort());
    for (const [name, [v, where]] of this.seen) expect(v, `${name}, ${where}`).toBeGreaterThan(limits[name]!);
  }
}

// A busy build machine needs more than the default five seconds for the solves.
setDefaultTimeout(30_000);

beforeAll(() => {
  lines = new HeadLines();
  for (let y = -SPAN; y <= SPAN; y += STEP) for (let x = -SPAN; x <= SPAN; x += STEP) grid.set(`${x},${y}`, shape(x, y));
});

test('the shape depends on the head position alone', () => {
  const other = new HeadLines();
  // The same positions in another order, with jumps across the plate between them.
  const all = [...grid.values()];
  let worst = 0;
  for (let i = 0; i < all.length; i++) {
    const g = all[(i * 1009) % all.length]!;
    worst = Math.max(worst, ...moves(g, shape(g.x, g.y, other)));
  }
  expect(worst).toBeLessThan(0.001);
});

test('no point outruns the head by more than 2.5 times', () => {
  let worst = 0;
  for (const g of grid.values())
    for (const [dx, dy] of [[STEP, 0], [0, STEP], [STEP, STEP], [STEP, -STEP]] as const) {
      const h = grid.get(`${g.x + dx},${g.y + dy}`);
      if (h) worst = Math.max(worst, ...moves(g, h).map((m) => m / Math.hypot(dx, dy)));
    }
  // Also over a tenth of a millimetre, so that no jump hides between grid points.
  for (const g of grid.values())
    for (const [dx, dy] of [[0.1, 0], [0, 0.1]] as const) worst = Math.max(worst, ...moves(g, shape(g.x + dx, g.y + dy)).map((m) => m / 0.1));
  expect(worst).toBeLessThan(2.5);
});

test('links keep their length and both ends stay fixed', () => {
  let worst = 0;
  for (const g of grid.values()) {
    const q = g.joints;
    for (let i = 0; i < C.links; i++) worst = Math.max(worst, Math.abs(Math.hypot(q[2 * i + 2]! - q[2 * i]!, q[2 * i + 3]! - q[2 * i + 1]!) - C.pitch));
    const dx = g.x + C.screw[0]! - q[2 * C.links]!;
    const dy = KY + g.y + C.screw[1]! - q[2 * C.links + 1]!;
    worst = Math.max(worst, Math.hypot(q[0]! - C.anchor[0]!, q[1]! - C.anchor[1]!), Math.abs(Math.hypot(dx, dy) - C.bracket));
  }
  expect(worst).toBeLessThan(0.001);
});

test('the chain has one bend and stays above its smallest radius', () => {
  const least = new Least();
  for (const g of grid.values()) {
    const q = g.joints;
    let last = START;
    let back = 0;
    let turn = 0;
    for (let i = 0; i <= C.links; i++) {
      const a = i < C.links ? Math.atan2(q[2 * i + 3]! - q[2 * i + 1]!, q[2 * i + 2]! - q[2 * i]!) : g.bracket;
      const d = Math.atan2(Math.sin(a - last), Math.cos(a - last));
      last = a;
      turn += d;
      if (d < 0) back -= d;
      least.add(i < C.links ? 'right turn at a joint' : 'right turn at the strap', (d * 180) / Math.PI, g);
      least.add('bend radius', C.pitch / 2 / Math.sin(Math.abs(d) / 2), g);
    }
    least.add('turn to the right', (-back * 180) / Math.PI, g);
    // One turn to the left, from the rear wall to the strap, without a loop.
    least.add('total turn', -Math.abs(turn - 2 * Math.PI - g.bracket + START), g);
  }
  // Behind the lid's rim the chain straightens from its mount to the rear wall.
  least.check({ 'bend radius': 28, 'right turn at a joint': -6.5, 'right turn at the strap': -8.5, 'turn to the right': -30, 'total turn': -1e-6 });
});

test('the chain touches neither itself nor the enclosure nor the head', () => {
  expect(C.anchor[2]! - C.halfHeight).toBeGreaterThan(ROOM.plate + 1);
  expect(C.anchor[2]! + C.halfHeight).toBeLessThan(ROOM.glass - 10);
  // Above the X rods and the flat of the head cover, which ends at z 412.
  expect(C.anchor[2]! - C.halfHeight).toBeGreaterThan(412 + 5);
  const least = new Least();
  for (const g of grid.values()) {
    const q = g.joints;
    for (let i = 0; i <= C.links; i++) {
      least.add('side wall', ROOM.side - Math.abs(q[2 * i]!) - C.halfWidth, g);
      least.add('rear wall', ROOM.rear - q[2 * i + 1]! - C.halfWidth, g);
      for (let b = i + 4; b < C.links; b++) least.add('other link', toLink(q[2 * i]!, q[2 * i + 1]!, q, b) - 2 * C.halfWidth, g);
    }
  }
  least.check({ 'side wall': 3, 'rear wall': 3, 'other link': 2 });
});

test('strap and cable pass in front of the rear run of the chain', () => {
  const least = new Least();
  for (const g of grid.values()) {
    const { x, y, joints: q, cable: c } = g;
    // The mount continues the first link backwards.
    const run = Float64Array.of(C.anchor[0]! - 14.6 * Math.cos(START), C.anchor[1]! - 14.6 * Math.sin(START), ...q.subarray(0, C.links + 2));
    const near = (px: number, py: number): number => {
      let m = Infinity;
      for (let b = 0; b <= C.links / 2; b++) m = Math.min(m, toLink(px, py, run, b));
      return m - C.halfWidth;
    };
    const cs = Math.cos(g.bracket);
    const sn = Math.sin(g.bracket);
    for (let i = 0; i < STRAP.length; i++)
      for (let f = 0; f < 1; f += 0.125) {
        const [a, b] = [STRAP[i]!, STRAP[(i + 1) % STRAP.length]!];
        const u = a[0] + (b[0] - a[0]) * f;
        const v = a[1] + (b[1] - a[1]) * f;
        least.add('strap', near(x + C.screw[0]! + u * cs - v * sn, KY + y + C.screw[1]! + u * sn + v * cs), g);
      }
    // Where the cable is as high as the chain.
    for (let i = 3 * (C.links + 2); i < c.length; i += 3) if (Math.abs(c[i + 2]! - C.anchor[2]!) < C.halfHeight + CABLE_R) least.add('cable', near(c[i]!, c[i + 1]!) - CABLE_R, g);
  }
  // At the rear edge of the travel they touch.
  least.check({ strap: -0.5, cable: -0.5 });
});

test('tube and cable stay clear of the chain, the bracket and each other', () => {
  const top = C.anchor[2]! + C.halfHeight;
  const bottom = C.anchor[2]! - C.halfHeight;
  const least = new Least();
  for (const g of grid.values()) {
    const { x, y, joints: q, tube: t, cable: c } = g;
    const strap = Float64Array.of(q[2 * C.links]!, q[2 * C.links + 1]!, x + C.screw[0]!, KY + y + C.screw[1]!);
    for (let i = 0; i < t.length; i += 3) {
      const [tx, ty, tz] = [t[i]!, t[i + 1]!, t[i + 2]!];
      least.add('tube to side wall', ROOM.side - Math.abs(tx) - TUBE_R, g);
      least.add('tube to lid', ROOM.glass - tz - TUBE_R, g);
      if (i / 3 <= FREE || tz < bottom - TUBE_R) continue;
      // Over the chain or beside it. The first point lies between the plates.
      if (tz < top + TUBE_R - 0.5) for (let b = 0; b < C.links; b++) least.add(i / 3 === FREE + 1 ? 'tube at its exit' : 'tube to chain', toLink(tx, ty, q, b) - C.halfWidth, g);
      if (tz < top) least.add('tube to strap', toLink(tx, ty, strap, 0), g);
      for (let b = 3 * C.links; b < c.length; b += 3) least.add('tube to cable', Math.hypot(tx - c[b]!, ty - c[b + 1]!, tz - c[b + 2]!) - TUBE_R - CABLE_R, g);
    }
    for (let b = 0; b < c.length; b += 3) least.add('cable to lid', ROOM.glass - c[b + 2]! - CABLE_R, g);
  }
  least.check({ 'tube to side wall': 1, 'tube to lid': 5, 'tube at its exit': -1, 'tube to chain': 1.5, 'tube to strap': 5, 'tube to cable': 2, 'cable to lid': 4 });
});

test('the demo print at real speed moves chain, tube and cable without a jump', () => {
  const twin = new SyntheticBackend({ seed: 7, gcode: demoGcode() });
  let last: Shape | null = null;
  let worst = 0;
  let frames = 0;
  // The start sequence, then four seconds out of every two minutes.
  for (let t = 0; t < 2600; ) {
    const watch = t < 40 || t % 120 < 4;
    twin.stepTick(watch ? 1 / 60 : 1);
    t = Number(twin.snapshot()!.vtimeNs) / 1e9;
    const p = twin.snapshot()!.pos;
    if (!watch) {
      last = null;
      continue;
    }
    const s = shape(p[0], p[1]);
    const d = last ? Math.hypot(s.x - last.x, s.y - last.y) : 0;
    if (last && d > 1e-3) worst = Math.max(worst, ...moves(last, s).map((m) => m / d));
    last = s;
    frames++;
  }
  expect(frames).toBeGreaterThan(7000);
  expect(worst).toBeLessThan(2.5);
});
