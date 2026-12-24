// The filament between its spool and the inlet tube, as numbers: how far the
// spool has turned, where the strand leaves the winding and how it hangs.
// Seen from the front the strand leaves on the right and goes up, as in
// FlashForge's video on loading filament, so the spool turns to the left.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DIMS } from './dims';
import { EDGE, LAYER, layerOf, THICK, TURNS } from './turns';

/** Radius of the outermost layer, to the middle of its strands. */
export const OUTER = DIMS.spool.wind - THICK / 2;
/** A core of about this size is left when nothing is wound on it. */
const CORE = 32;

export interface Winding {
  /** Layers used up, and radius of the one in use, mm. */
  layer: number;
  radius: number;
  /** Height of the strand over its layer where it leaves, mm. */
  lift: number;
  /** Where the strand leaves, mm from the middle of the spool towards the viewer. */
  lay: number;
  /** Side to which it moves on: 1 towards the viewer. */
  side: 1 | -1;
  /** Turns of the layer that are left. */
  left: number;
  /** Turn of the spool, radians, to the left as seen from the front. */
  angle: number;
}

/** The winding after `out` mm have left it. It begins in the middle of a layer. */
export function winding(out: number): Winding {
  let layer = 0;
  let radius = OUTER;
  let left = TURNS / 2;
  let angle = 0;
  for (;;) {
    const turns = out / (2 * Math.PI * radius);
    if (turns <= left || radius - LAYER < CORE) {
      // More than a layer wound back on stays at the flange.
      left = Math.max(0, Math.min(TURNS, left - turns));
      angle += turns * 2 * Math.PI;
      const side = layer % 2 === 0 ? 1 : -1;
      const { at, lift } = layerOf(layer).at(left);
      return { layer, radius, lift, lay: side * (EDGE - at), side, left, angle };
    }
    out -= left * 2 * Math.PI * radius;
    angle += left * 2 * Math.PI;
    left = TURNS;
    layer++;
    radius -= LAYER;
  }
}

/** Step in length over which one shape leads to the next, mm. */
const WALK = 5;
/** End of the inlet tube from the axis of the spool: right, up, towards the viewer. */
const INLET = [39.5, 131, 12] as const;
/** Direction of the strand there, up and a little to the left, radians. */
const ENTRY = Math.atan2(19, -8.5);
export const NODES = 25;
/** The strand on its way through the tube, from the axis of the spool, and its length, mm. */
export const INSIDE: readonly (readonly [x: number, y: number, z: number])[] = [[31, 149.5, 14], [25.5, 165, 21]];
const HIDDEN = 37;

/**
 * Least length between the winding and the tube that leaves the strand room to
 * bend. The first term is a straight pull off the winding.
 */
function taut(radius: number, lay: number): number {
  const d = Math.hypot(INLET[0], INLET[1]);
  const turn = Math.atan2(INLET[1], INLET[0]) - Math.acos(radius / d);
  const flat = Math.sqrt(d * d - radius * radius) + radius * turn;
  return flat + 0.3 + (0.6 * (INLET[2] - lay) ** 2) / flat;
}

/**
 * A springy strand of given length, clamped at both ends: on the winding, where
 * its neighbours hold it, and in the tube. Between them it takes the shape of a
 * bent rod at rest, so nothing swings and the picture rate does not matter.
 */
export class Strand {
  /** Right, up, towards the viewer from the axis of the spool; node 0 is on the winding. */
  readonly p = new Float64Array(NODES * 3);
  /** Bend at the winding and force along both axes, in units that make them near 1. */
  private x = [0.3, 0, 0];
  private readonly r = [0, 0, 0];

  /** Follow the rod for the unknowns `x`; how far it misses the tube goes to `r`. */
  private shoot(x: readonly number[], length: number, radius: number, lay: number, r: number[], keep: boolean): number {
    const h = length / (NODES - 1);
    const fx = x[1]! / 1e4;
    const fy = x[2]! / 1e4;
    const dz = INLET[2] - lay;
    let k = x[0]! / 50;
    let th = Math.PI / 2;
    let px = radius;
    let py = 0;
    if (keep) this.p.set([px, py, lay]);
    for (let i = 1; i < NODES; i++) {
      // Part of the length goes sideways, to the depth of the tube.
      const u = (i - 0.5) / (NODES - 1);
      const step = h * Math.sqrt(1 - Math.min(0.9, ((6 * u * (1 - u) * dz) / length) ** 2));
      const c0 = Math.cos(th);
      const s0 = Math.sin(th);
      const a0 = fx * s0 - fy * c0;
      const tm = th + (k * step) / 2 + (a0 * step * step) / 8;
      const cm = Math.cos(tm);
      const sm = Math.sin(tm);
      const am = fx * sm - fy * cm;
      th += k * step + (am * step * step) / 2;
      const c1 = Math.cos(th);
      const s1 = Math.sin(th);
      px += (step / 6) * (c0 + 4 * cm + c1);
      py += (step / 6) * (s0 + 4 * sm + s1);
      k += (step / 6) * (a0 + 4 * am + fx * s1 - fy * c1);
      if (keep) {
        const v = i / (NODES - 1);
        this.p.set([px, py, lay + dz * v * v * (3 - 2 * v)], 3 * i);
      }
    }
    r[0] = (px - INLET[0]) / 50;
    r[1] = (py - INLET[1]) / 50;
    r[2] = th - ENTRY;
    return r[0] ** 2 + r[1] ** 2 + r[2] ** 2;
  }

  private at = NaN;

  /** Shape for a length; false if none was found, then the last one stays. */
  solve(length: number, radius: number, lay: number): boolean {
    let x: number[] | null = Math.abs(length - this.at) < WALK ? this.search(this.x, length, radius, lay) : null;
    if (!x) {
      // A long strand has more than one shape at rest. The one that grows out of the pulled strand is wanted.
      const more = Math.max(0, length - taut(radius, lay) - 3);
      const n = Math.ceil(more / WALK);
      x = [0.3, 0, 0];
      for (let i = n; i >= 0 && x; i--) x = this.search(x, length - (n && (i * more) / n), radius, lay);
    }
    if (!x) return false;
    this.x = x;
    this.at = length;
    this.shoot(x, length, radius, lay, this.r, true);
    return true;
  }

  /** Levenberg-Marquardt on the three unknowns. */
  private search(from: readonly number[], length: number, radius: number, lay: number): number[] | null {
    let x = [...from];
    const r = [0, 0, 0];
    const q = [0, 0, 0];
    const J = [q.slice(), q.slice(), q.slice()];
    let e = this.shoot(x, length, radius, lay, r, false);
    let mu = 1e-3;
    for (let it = 0; it < 60; it++) {
      if (e < 1e-10) return x;
      for (let j = 0; j < 3; j++) {
        const at = x.slice();
        at[j]! += 1e-4;
        this.shoot(at, length, radius, lay, q, false);
        for (let i = 0; i < 3; i++) J[i]![j] = (q[i]! - r[i]!) / 1e-4;
      }
      for (;;) {
        const step = damped(J, r, mu);
        const at = x.map((v, j) => v - step[j]!);
        const next = this.shoot(at, length, radius, lay, q, false);
        if (next < e) {
          [x, e] = [at, next];
          for (let i = 0; i < 3; i++) r[i] = q[i]!;
          mu = Math.max(1e-12, mu / 8);
          break;
        }
        mu *= 4;
        if (mu > 1e8) return null;
      }
    }
    return null;
  }
}

/** Solves (JᵀJ + mu·diag) s = Jᵀr for three unknowns. */
function damped(J: readonly (readonly number[])[], r: readonly number[], mu: number): [number, number, number] {
  const a = (i: number, j: number) => (J[0]![i]! * J[0]![j]! + J[1]![i]! * J[1]![j]! + J[2]![i]! * J[2]![j]!) * (i === j ? 1 + mu : 1) + (i === j ? 1e-12 : 0);
  const b = (i: number) => J[0]![i]! * r[0]! + J[1]![i]! * r[1]! + J[2]![i]! * r[2]!;
  const [m, n, o, p, q, s] = [a(0, 0), a(0, 1), a(0, 2), a(1, 1), a(1, 2), a(2, 2)];
  const [u, v, w] = [b(0), b(1), b(2)];
  const [A, B, C] = [p * s - q * q, o * q - n * s, n * q - o * p];
  const d = m * A + n * B + o * C;
  return [(A * u + B * v + C * w) / d, (B * u + (m * s - o * o) * v + (n * o - m * q) * w) / d, (C * u + (n * o - m * q) * v + (m * p - n * n) * w) / d];
}

/** Slack, mm: below REST the strand pulls at the spool, below TAUT it takes it along, beyond LOOSE it is wound back. */
const REST = 5;
const TAUT = 0.5;
const LOOSE = 45;
/** How softly the spool follows the pull, s. */
const FOLLOW = 0.4;
/** A step back by more than this is another state of the machine, not a retraction, mm. */
const OTHER = 150;
/** Taken out, the strand ends this far from the winding, mm; time to take it out or put it in, s. */
export const STUB = 48;
const CHANGE = 0.5;

/**
 * Filament that has left the spool is what the extruder took, plus the free
 * strand. The spool only gives when pulled; a retraction makes slack, which the
 * next feed takes up first.
 */
export class Unrolling {
  /** Length off the winding, less the free strand at the start, mm. */
  out = 0;
  /** Length by which the strand is drawn out and wound back, 0 to all but the stub. */
  drawn = 0;
  wound = winding(0);
  length = 0;
  private fed = NaN;

  /** Free length without slack, less that of the start. */
  private need(): number {
    const { radius, lift, lay } = winding(this.out);
    return taut(radius + lift, lay) - taut(OUTER, 0);
  }

  get slack(): number {
    return this.out - this.fed - this.need();
  }

  /** `dt` seconds later, with `fed` mm taken by the extruder. */
  update(fed: number, present: boolean, dt: number): void {
    const other = !(Math.abs(fed - this.fed) < Infinity) || this.fed - fed > OTHER;
    this.fed = fed;
    if (other) {
      this.out = fed + REST;
      // How much must hang free depends a little on where the strand leaves.
      for (let i = 0; i < 4; i++) this.out -= this.slack - REST;
      this.drawn = present ? 0 : this.most;
    }
    const pull = REST - this.slack;
    if (pull > 0) this.out += pull * (1 - Math.exp(-dt / FOLLOW));
    // From a new, smaller layer the way to the tube is longer at once.
    for (let i = 0; i < 3; i++) this.out += Math.max(0, TAUT - this.slack);
    this.out -= Math.max(0, this.slack - LOOSE);
    const goal = present ? 0 : this.most;
    this.drawn += (goal - this.drawn) * (1 - Math.exp(-dt / CHANGE));
    if (Math.abs(goal - this.drawn) < 0.1) this.drawn = goal;
    this.wound = winding(this.out - this.drawn);
    this.length = taut(this.wound.radius + this.wound.lift, this.wound.lay) + this.slack;
  }

  /** Length of the strand to be seen, from the winding to its end in the tube or outside. */
  get shown(): number {
    return this.length + HIDDEN - this.drawn;
  }

  private get most(): number {
    const { radius, lift, lay } = winding(this.out);
    return taut(radius + lift, lay) + REST - STUB + HIDDEN;
  }
}
