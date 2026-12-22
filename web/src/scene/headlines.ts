// Drag chain, filament tube and head cable as a pure function of the head
// position. No state is carried between frames: the same position always gives
// the same shape.
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Sizes come from photographs of the open printer. The top view (maker's wiki)
// is scaled by the teeth of the X belts (GT2, 2 mm pitch), which run 70 mm below
// the chain; the height of the chain is an estimate, and 10 mm there change the
// scale by 2.5 %. Joints are 13.5 mm apart (22 pins, deviation 0.35 mm). A second
// view, solved from the lid opening, shows the chain ending at x = 33, which
// makes 28 links. The mount itself is hidden; its place at y = 137.5 fits the
// pins as well as any place from 126 to 139 and leaves room for the strap. The
// strap turns on its screw: it is at 32 degrees in the top view and along the X
// axis in a third photograph. The 22 pins of the top view are met within 1.0 mm
// rms, 1.6 mm at most.

import { DIMS, KY } from './dims';
import { Rod } from './rod';

const C = DIMS.chain;
/** Klipper travel with a small margin, mm, and the size of the shape table. */
const REACH = 112;
const NODES = 9;
const TUBE_LINKS = 12;

/** Direction in which the chain leaves its mount. */
const START = Math.PI + (C.anchorTurn * Math.PI) / 180;
/** Rear corner of the strap as an obstacle for the chain: x, y from the nozzle, radius. */
const STRAP = [0, 36, 14] as const;
/** The cable loop leans forward rather than pass this line, mm. */
const LOOP_REAR = 120.5;

/** Tube from the filament sensor to the chain. */
const ENTRY: readonly (readonly [number, number, number])[] = [
  [133, 168, 429],
  [104, 162, 431],
  [72, 147, 431],
  [50, 139, 430],
];
/** Plan distance to the hole at which the tube turns down, mm. */
const TURN_DOWN = 18;
const DROP = [18, 12, 6, 2, 0] as const;
/** Angle between tube and chain at the exit; small where the wall is close. */
const leave = (heading: number): number => 0.42 - 0.27 * Math.sin(heading) ** 4;
/** Distance the tube keeps from the middle of the last links, mm. */
const BESIDE = 9.5;
/** Height it gains over its first links, so that it can pass over the chain. */
const OVER = 9;
/** Head position left of which the tube rises within two links, mm. */
const RISE_EARLY = 5;

/** The half that carries cable and tube is stiffer than the cable alone. */
const chainStiffness = (i: number): number => 1 + 2.4 / (1 + Math.exp((i - 14.7) / 1.2));

/**
 * Direction of the strap in degrees over the travel, 56 mm apart: rows from
 * the front to the rear, columns from left to right. The top view shows it
 * about 22 degrees below the direction with no torque on the screw; the other
 * entries are that direction less the same offset. The left column is chosen
 * so that the bend fits beside the head with a radius above 28 mm. All but the
 * photographed position are estimates.
 */
const TURN: readonly (readonly number[])[] = [
  [-45, -30, -25, -18, -15],
  [25, -5, -8, 0, 2],
  [78, 25, 12, 20, 22],
  [85, 45, 26, 40, 42],
  [85, 55, 40, 58, 60],
];

/** Smooth surface (Catmull-Rom) through a square table over the travel, straight beyond its ends. */
class Patch {
  private readonly at = new Int32Array(2);
  private readonly w = new Float64Array(8);

  constructor(private readonly n: number) {}

  /** Choose the position for the calls of `value` that follow. */
  move(x: number, y: number): void {
    const { n, w } = this;
    for (let k = 0; k < 2; k++) {
      const t = (((k ? y : x) + REACH) / (2 * REACH)) * (n - 1);
      const i = Math.min(n - 2, Math.max(0, Math.floor(t)));
      const f = t - i;
      const a = -0.5 * f * (1 - f) ** 2;
      const d = -0.5 * f * f * (1 - f);
      let b = 1 + f * f * (1.5 * f - 2.5);
      let c = 1 - a - b - d;
      // The missing neighbour at an edge continues the line.
      if (i === 0) {
        b += 2 * a;
        c -= a;
      }
      if (i === n - 2) {
        c += 2 * d;
        b -= d;
      }
      this.at[k] = i;
      w.set([i === 0 ? 0 : a, b, c, i === n - 2 ? 0 : d], 4 * k);
    }
  }

  value(v: (row: number, col: number) => number): number {
    const { n, w, at } = this;
    let sum = 0;
    for (let r = 0; r < 4; r++) {
      const row = at[1]! + r - 1;
      if (row < 0 || row >= n) continue;
      for (let c = 0; c < 4; c++) {
        const col = at[0]! + c - 1;
        if (col >= 0 && col < n) sum += w[4 + r]! * w[c]! * v(row, col);
      }
    }
    return sum;
  }
}

export class HeadLines {
  readonly links: number = C.links;
  /** Chain pins x, y in plan (Blender axes); the last one joins the bracket. */
  readonly joints: Float64Array;
  /** Free part of the filament tube in plan, from the chain to the head. */
  readonly tube: Float64Array;
  /** Control points x, y, z of the filament tube and of the head cable. */
  readonly tubeLine = new Float64Array(3 * (ENTRY.length + C.tubeExit + 1 + TUBE_LINKS - 2 + DROP.length + 1));
  readonly cableLine = new Float64Array(3 * (C.links + 1 + 7));
  /** Direction of the strap, radians. */
  bracket = 0;
  /** Largest Newton step left at the last solution, radians. */
  residual = 0;

  private readonly chain = new Rod(C.pitch, C.links, chainStiffness, { xMin: C.xMin, yMax: C.yMax, radius: C.bendLimit, post: [0, 0, 0], back: 0.02 });
  /** The tube may enter the head from any side. */
  private readonly hose = new Rod(C.tubeLength / TUBE_LINKS, TUBE_LINKS, (i) => (i < TUBE_LINKS ? 1 : 0));
  /** Headings of chain and tube links at the table positions. */
  private readonly table: Float64Array[] = [];
  private readonly nodes = new Patch(NODES);
  private readonly turn = new Patch(TURN.length);
  private readonly s = new Float64Array(C.links + 2);
  private readonly t = new Float64Array(TUBE_LINKS + 2);

  constructor() {
    this.joints = this.chain.p;
    this.tube = this.hose.p;
    // Least bending at each table position, reached from the photographed one
    // in small steps so that all of them have the one bend on the left: first
    // along Y in the middle, then sideways.
    const { s, t } = this;
    const mid = (NODES - 1) / 2;
    const cell = (2 * REACH) / (NODES - 1);
    const at = [0, 78];
    const go = (x: number, y: number): void => {
      const [ax, ay] = [at[0]!, at[1]!];
      const n = Math.ceil(Math.hypot(x - ax, y - ay) / 2) + 1;
      for (let i = 1; i <= n; i++) {
        this.ends(ax + ((x - ax) * i) / n, ay + ((y - ay) * i) / n);
        if (this.residual > 1e-6) throw new Error(`No chain shape at ${x}, ${y}`);
      }
      at[0] = x;
      at[1] = y;
    };
    for (let i = 0; i < C.links; i++) s[i] = Math.PI * (1 + (1.2 * i) / C.links);
    for (let i = 0; i < TUBE_LINKS; i++) t[i] = Math.PI * (1.9 + (0.45 * i) / TUBE_LINKS);
    go(0, 78);
    const start = [s.slice(), t.slice()] as const;
    const back = (from: readonly [Float64Array, Float64Array], x: number, y: number): void => {
      s.set(from[0]);
      t.set(from[1]);
      at[0] = x;
      at[1] = y;
    };
    for (let r = 0; r < NODES; r++) {
      const y = r * cell - REACH;
      back(start, 0, 78);
      go(0, y);
      const middle = [s.slice(), t.slice()] as const;
      for (const side of [-1, 1]) {
        back(middle, 0, y);
        for (let c = mid; c >= 0 && c < NODES; c += side) {
          go(c * cell - REACH, y);
          this.table[r * NODES + c] = Float64Array.from([...s.subarray(0, C.links), ...t.subarray(0, TUBE_LINKS)]);
        }
      }
    }
    // Between the table positions the blended shape is the rest shape and only
    // the ends have to be met, so the shape cannot snap to another one.
    this.chain.limits = null;
  }

  /** Meet both ends for a head position, from the headings in s and t. */
  private ends(x: number, y: number): void {
    const { s, t } = this;
    this.turn.move(x, y);
    const a = (this.turn.value((r, c) => TURN[r]![c]!) * Math.PI) / 180;
    this.bracket = a;
    const px = x + C.screw[0]! - C.bracket * Math.cos(a + C.bracketSkew);
    const py = KY + y + C.screw[1]! - C.bracket * Math.sin(a + C.bracketSkew);
    // At the rear the strap pushes the chain back towards the wall.
    if (this.chain.limits) this.chain.limits.post = [x + STRAP[0], KY + y + STRAP[1], STRAP[2]];
    else this.chain.rest[C.links] = 2 * Math.PI + a - s[C.links - 1]!;
    const e = this.chain.solve(C.anchor[0]!, C.anchor[1]!, START, px, py, 2 * Math.PI + a, s);
    // The tube leaves on the outer side of the chain, along its direction.
    const j = C.tubeExit;
    const h = (s[j - 1]! + s[j]!) / 2;
    const q = this.joints;
    const off = C.halfWidth;
    const ox = q[2 * j]! + Math.sin(h) * off;
    const oy = q[2 * j + 1]! - Math.cos(h) * off;
    // At the left edge the last links lie over the hole; the tube leans aside.
    const nx = Math.sin(a + C.bracketSkew);
    const ny = -Math.cos(a + C.bracketSkew);
    const room = (C.tubeHole[0]! - C.screw[0]!) * nx + (C.tubeHole[1]! - C.screw[1]!) * ny;
    const lean = Math.log1p(Math.exp(BESIDE - room));
    const hx = x + C.tubeHole[0]! + lean * nx;
    const hy = KY + y + C.tubeHole[1]! + lean * ny;
    // The tube slides in the chain: its free part grows before it gets taut.
    const tight = 1.05 * Math.hypot(hx - ox, hy - oy) - C.tubeLength;
    this.hose.pitch = (C.tubeLength + 5 * Math.log1p(Math.exp(tight / 5))) / TUBE_LINKS;
    const f = this.hose.solve(ox, oy, h - leave(h), hx, hy, 0, t);
    this.residual = Math.max(e, f);
  }

  /** Solve for a head position in Klipper coordinates. */
  solve(x: number, y: number): void {
    const { s, t, table, chain, hose } = this;
    const L = C.links;
    this.nodes.move(x, y);
    for (let i = 0; i < L; i++) {
      s[i] = this.nodes.value((r, c) => table[r * NODES + c]![i]!);
      chain.rest[i] = s[i]! - (i > 0 ? s[i - 1]! : START);
    }
    const out = (s[C.tubeExit - 1]! + s[C.tubeExit]!) / 2;
    for (let i = 0; i < TUBE_LINKS; i++) {
      t[i] = this.nodes.value((r, c) => table[r * NODES + c]![L + i]!);
      hose.rest[i] = i > 0 ? t[i]! - t[i - 1]! : t[0]! - out + leave(out);
    }
    s[L] = s[L + 1] = t[TUBE_LINKS] = t[TUBE_LINKS + 1] = 0;
    this.ends(x, y);
    this.lines(x, y);
  }

  /** Tube and cable run side by side in the chain, then each to its hole. */
  private lines(x: number, y: number): void {
    const { s, joints: q, tube: h } = this;
    const z = C.anchor[2]!;
    let out = this.tubeLine;
    let o = 0;
    const put = (a: number, b: number, c: number): void => {
      out[o++] = a;
      out[o++] = b;
      out[o++] = c;
    };
    /** Pin i moved sideways, positive towards the outside of the bend. */
    const beside = (i: number, d: number, dz: number): void => {
      const a = i === 0 ? s[0]! : i === C.links ? s[i - 1]! : (s[i - 1]! + s[i]!) / 2;
      put(q[2 * i]! + Math.sin(a) * d, q[2 * i + 1]! - Math.cos(a) * d, z + dz);
    };
    for (const e of ENTRY) put(...e);
    for (let i = 0; i <= C.tubeExit; i++) beside(i, i === C.tubeExit ? C.halfWidth : i === C.tubeExit - 1 ? 3.6 : 2.4, 1);
    const top = z + 1 + OVER;
    // On the left it crosses the chain soon after the exit and has to rise at once.
    const rise = 1.8 + 1.3 / (1 + Math.exp((RISE_EARLY - x) / 10));
    for (let i = 1; i <= TUBE_LINKS - 2; i++) {
      // Out between the plates first, then up.
      const f = Math.min(1, (i - 0.5) / rise);
      put(h[2 * i]!, h[2 * i + 1]!, z + 1 + OVER * f * f * (3 - 2 * f));
    }
    for (const d of DROP) {
      const f = d / this.hose.pitch;
      const i = TUBE_LINKS - 1 - Math.min(1, Math.floor(f));
      const g = 1 - (f - (TUBE_LINKS - 1 - i));
      const r = TURN_DOWN;
      put(h[2 * i]! + (h[2 * i + 2]! - h[2 * i]!) * g, h[2 * i + 1]! + (h[2 * i + 3]! - h[2 * i + 1]!) * g, top - r + Math.sqrt(Math.max(0, r * r - (r - d) * (r - d))));
    }
    put(x + C.tubeHole[0]!, KY + y + C.tubeHole[1]!, C.tubeHole[2]!);

    out = this.cableLine;
    o = 0;
    for (let i = 0; i <= C.links; i++) beside(i, -2, -1);
    const cs = Math.cos(this.bracket);
    const sn = Math.sin(this.bracket);
    const sx = x + C.screw[0]!;
    const sy = KY + y + C.screw[1]!;
    const inBracket = (u: number, v: number, w: number): void => put(sx + u * cs - v * sn, sy + u * sn + v * cs, w);
    inBracket(-17, 0, z);
    inBracket(-8, 3, z + 5);
    const cx = x + C.cableHole[0]!;
    const cy = KY + y + C.cableHole[1]!;
    const lean = 2 * Math.log1p(Math.exp((cy + 2 - LOOP_REAR) / 2));
    put(cx - 6, cy + 2 - lean, z + 12.5);
    put(cx - 1.5, cy + 1 - lean, z + 10);
    put(cx, cy - lean, z + 2);
    put(cx, cy - lean, z - 8);
    put(cx, cy, C.cableHole[2]!);
  }
}
