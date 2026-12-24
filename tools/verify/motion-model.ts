// Where the nozzle and the filament should be at every moment of a print, from
// the G-code and the printer settings: speeds between moves, input shaping and
// pressure advance. It is written from Klipper's documentation (Kinematics.md,
// Config_Reference.md, Resonance_Compensation.md) and from the definition of
// the MZV shaper. It shares no code with Klipper.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type BedMesh, readConfig, splitMove } from './bed-mesh.ts';

export interface MachineLimits {
  maxVelocity: number;
  maxAccel: number;
  maxAccelToDecel: number;
  maxZVelocity: number;
  maxZAccel: number;
  squareCornerVelocity: number;
  /** Instantaneous corner velocity of the extruder, mm/s of filament. */
  extruderCornerVelocity: number;
  /** Limits for moves of the extruder alone, mm/s and mm/s^2 of filament. */
  extrudeOnly: [velocity: number, accel: number];
  pressureAdvance: number;
  smoothTime: number;
  /** MZV frequency per axis in Hz; 0 leaves the axis unshaped. */
  shaperHz: [x: number, y: number];
  dampingRatio: [x: number, y: number];
  /** SET_GCODE_OFFSET Z= and the mesh, as set before the print. */
  zOffset: number;
  mesh: BedMesh | null;
}

/** Settings from Klipper config files; a later text overrides an earlier one. */
export function parseConfig(texts: readonly string[]): MachineLimits {
  const v = readConfig(texts);
  const num = (key: string, fallback?: number) => {
    const text = v.get(key);
    const n = text === undefined ? fallback : Number(text);
    if (n === undefined || !Number.isFinite(n)) throw new Error(`config: ${key} is missing or no number`);
    return n;
  };
  const axis = (a: 'x' | 'y') => {
    const hz = num(`input_shaper.shaper_freq_${a}`, 0);
    const type = v.get(`input_shaper.shaper_type_${a}`) ?? v.get('input_shaper.shaper_type') ?? 'mzv';
    if (hz > 0 && type !== 'mzv') throw new Error(`config: shaper ${type} is not modelled, only mzv`);
    return hz;
  };
  const maxAccel = num('printer.max_accel');
  // The filament of a printing move with a cross section of 4 * nozzle^2.
  const ratio = (4 * num('extruder.nozzle_diameter') ** 2) / (Math.PI * (num('extruder.filament_diameter') / 2) ** 2);
  return {
    maxVelocity: num('printer.max_velocity'),
    maxAccel,
    maxAccelToDecel: num('printer.max_accel_to_decel', maxAccel / 2),
    maxZVelocity: num('printer.max_z_velocity', num('printer.max_velocity')),
    maxZAccel: num('printer.max_z_accel', maxAccel),
    squareCornerVelocity: num('printer.square_corner_velocity', 5),
    extruderCornerVelocity: num('extruder.instantaneous_corner_velocity', 1),
    extrudeOnly: [
      num('extruder.max_extrude_only_velocity', num('printer.max_velocity') * ratio),
      num('extruder.max_extrude_only_accel', maxAccel * ratio),
    ],
    pressureAdvance: num('extruder.pressure_advance', 0),
    smoothTime: num('extruder.pressure_advance_smooth_time', 0.04),
    shaperHz: [axis('x'), axis('y')],
    dampingRatio: [num('input_shaper.damping_ratio_x', 0.1), num('input_shaper.damping_ratio_y', 0.1)],
    zOffset: 0,
    mesh: null,
  };
}

type Vec = [x: number, y: number, z: number];

export interface Move {
  from: Vec;
  to: Vec;
  /** Filament in mm; negative pulls it back. */
  e: number;
  /** Length of the way; the filament length if only the extruder moves. */
  length: number;
  accel: number;
  /** Squared top speed, before the look-ahead. */
  cruise2: number;
  /** Squared speed gained over the length at the smoothing acceleration. */
  smooth2: number;
  /** Squared speed allowed at the start, from the corner alone. */
  corner2: number;
  advance: number;
  /** How far a rounded corner may stay away from the real one, mm. */
  corner: number;
  /** The machine stops before this move, whatever follows. */
  stop: boolean;
  /** Line of the G-code, from 1. */
  line: number;
}

/**
 * Squared speed for the corner between two moves; 0 if either moves no axis.
 * Direction and length are computed in Klipper's order, see planSpeeds().
 */
function cornerSpeed2(a: Move, b: Move, extruderCorner: number): number {
  const dir = (m: Move) => m.to.map((v, i) => (v - m.from[i]!) * (1 / m.length));
  const still = (m: Move) => m.to.every((v, i) => v === m.from[i]);
  if (still(a) || still(b)) return 0;
  const [p, q] = [dir(a), dir(b)];
  const cos = -(p[0]! * q[0]! + p[1]! * q[1]! + p[2]! * q[2]!);
  let v2 = Math.min(a.cruise2, b.cruise2);
  const flow = Math.abs(b.e / b.length - a.e / a.length);
  if (flow > 0) v2 = Math.min(v2, (extruderCorner / flow) ** 2);
  if (cos > 0.999999) return 0;
  if (cos < -0.999999) return v2;
  // Half of the angle between the ways, 45 degrees at a square corner.
  const sin = Math.sqrt((1 - cos) / 2);
  const tan = sin / Math.sqrt((1 + cos) / 2);
  // An arc that stays within a distance d of the corner has the radius
  // d*sin/(1-sin).
  const radius = sin / (1 - sin);
  for (const m of [a, b]) {
    // The arc must also begin within the nearer half of each move.
    v2 = Math.min(v2, m.corner * radius * m.accel, (m.length / 2) * tan * m.accel);
  }
  return v2;
}

export function parseMotion(gcode: string, limits: MachineLimits): Move[] {
  const moves: Move[] = [];
  // Where the G-code is, and where the nozzle is with the offset and the mesh.
  const at: Vec = [0, 0, 0];
  let nozzle: Vec = [0, 0, 0];
  let [e, relative, relativeE] = [0, false, false];
  let { maxVelocity, maxAccel, maxAccelToDecel, squareCornerVelocity, pressureAdvance } = limits;
  let stop = true;
  let known = false;
  let feed = limits.maxVelocity;
  const add = (from: Vec, to: Vec, de: number, line: number) => {
    const way = Math.sqrt((to[0] - from[0]) ** 2 + (to[1] - from[1]) ** 2 + (to[2] - from[2]) ** 2);
    const length = way > 1e-9 ? way : Math.abs(de);
    if (length < 1e-9) return;
    let v = Math.min(feed, maxVelocity);
    let accel = maxAccel;
    if (way < 1e-9) [v, accel] = [Math.min(feed, limits.extrudeOnly[0]), limits.extrudeOnly[1]];
    const dz = Math.abs(to[2] - from[2]);
    if (way > 1e-9 && dz > 0) {
      v = Math.min(v, (limits.maxZVelocity * way) / dz);
      accel = Math.min(accel, (limits.maxZAccel * way) / dz);
    }
    const m: Move = {
      from, to, e: de, length, accel, cruise2: v * v, smooth2: 2 * length * Math.min(accel, maxAccelToDecel, maxAccel),
      corner2: 0, advance: pressureAdvance, stop,
      // A square corner at full acceleration gets the configured speed.
      corner: (squareCornerVelocity ** 2 * (Math.SQRT2 - 1)) / maxAccel, line,
    };
    const last = moves.at(-1);
    if (last && !stop) m.corner2 = cornerSpeed2(last, m, limits.extruderCornerVelocity);
    moves.push(m);
    stop = false;
  };
  gcode.split(/\r?\n/).forEach((raw, i) => {
    const [cmd = '', ...words] = raw.replace(/;.*$/, '').trim().toUpperCase().split(/\s+/);
    const arg = (k: string) => {
      const w = words.find((x) => x.startsWith(k));
      const n = w === undefined ? undefined : Number(w.slice(k.length));
      if (Number.isNaN(n)) throw new Error(`line ${i + 1}: ${raw}`);
      return n;
    };
    if (cmd === 'G90') relative = false;
    else if (cmd === 'G91') relative = true;
    else if (cmd === 'M82') relativeE = false;
    else if (cmd === 'M83') relativeE = true;
    else if (cmd === 'G92') {
      if (arg('X') !== undefined || arg('Y') !== undefined || arg('Z') !== undefined) throw new Error(`line ${i + 1}: G92 of an axis is not modelled`);
      e = arg('E') ?? e;
    } else if (cmd === 'SET_VELOCITY_LIMIT') {
      maxVelocity = arg('VELOCITY=') ?? maxVelocity;
      maxAccel = arg('ACCEL=') ?? maxAccel;
      maxAccelToDecel = arg('ACCEL_TO_DECEL=') ?? maxAccelToDecel;
      squareCornerVelocity = arg('SQUARE_CORNER_VELOCITY=') ?? squareCornerVelocity;
    } else if (cmd === 'SET_PRESSURE_ADVANCE') {
      pressureAdvance = arg('ADVANCE=') ?? pressureAdvance;
      stop = true;
    } else if (cmd === 'G28') {
      // Homing moves are not in the G-code; go on from the next full position.
      stop = true;
      known = false;
    } else if (/^(G4|M400|M109|M190)$/.test(cmd)) stop = true;
    else if (/^(G2|G3|M204|M220|M221|SET_GCODE_OFFSET|SET_INPUT_SHAPER)$/.test(cmd)) throw new Error(`line ${i + 1}: ${cmd} is not modelled`);
    else if (cmd === 'G0' || cmd === 'G1') {
      const to = (['X', 'Y', 'Z'] as const).map((k, a) => {
        const n = arg(k);
        return n === undefined ? at[a]! : relative ? at[a]! + n : n;
      }) as Vec;
      const w = arg('E');
      const de = w === undefined ? 0 : relativeE || relative ? w : w - e;
      e += de;
      feed = (arg('F') ?? feed * 60) / 60;
      const way = Math.hypot(to[0] - at[0], to[1] - at[1], to[2] - at[2]);
      const length = way > 1e-9 ? way : Math.abs(de);
      const complete = known || [arg('X'), arg('Y'), arg('Z')].every((n) => n !== undefined);
      if (length < 1e-9) {
        known = complete;
        return;
      }
      const parts = !limits.mesh ? [{ f: 1, dz: 0 }]
        : splitMove(limits.mesh, [at[0], at[1], at[2] + limits.zOffset], [to[0], to[1], to[2] + limits.zOffset]);
      let done = 0;
      for (const { f, dz } of parts) {
        // Exact at the end: a rounding error would turn a retraction into a move.
        const on = (a: 0 | 1 | 2) => (f === 1 ? to[a] : at[a] + (to[a] - at[a]) * f);
        const next: Vec = [on(0), on(1), on(2) + limits.zOffset + dz];
        // The first move only leads to a known place.
        if (known || way < 1e-9) add(nozzle, next, de * (f - done), i + 1);
        [nozzle, done] = [next, f];
      }
      known = complete;
      at.splice(0, 3, ...to);
    }
  });
  return moves;
}

export interface Timed {
  move: Move;
  /** Start in s, and the squared speeds at the start, the top and the end. */
  t: number;
  start2: number;
  top2: number;
  end2: number;
}

/**
 * The fastest speeds that keep the corner limits and the acceleration. On top,
 * a move that has to brake goes no faster than it could with the smoothing
 * acceleration ("smoothed look-ahead").
 *
 * At the turns of a filling at 45 degrees with ACCEL_TO_DECEL half of ACCEL the
 * speed at the end of a move equals what it can gain over its length. The last
 * bit then decides which limit holds, so there is no tolerance in that comparison.
 */
export function planSpeeds(moves: readonly Move[]): Timed[] {
  const n = moves.length;
  const limit = (gain: (m: Move) => number) => {
    const v2 = moves.map((m) => m.corner2);
    v2.push(0);
    for (let i = 0; i < n; i++) v2[i + 1] = Math.min(v2[i + 1]!, v2[i]! + gain(moves[i]!));
    for (let i = n - 1; i >= 0; i--) v2[i] = Math.min(v2[i]!, v2[i + 1]! + gain(moves[i]!));
    return v2;
  };
  const smooth = limit((m) => m.smooth2);
  const peak = moves.map((m, i) => Math.min(m.cruise2, (smooth[i]! + smooth[i + 1]! + m.smooth2) / 2));
  // A move that gains speed over its whole length has no top of its own; the
  // next move that has one limits it.
  const cap = [...peak];
  for (let i = n - 2; i >= 0; i--) {
    if (smooth[i]! + moves[i]!.smooth2 <= smooth[i + 1]!) cap[i] = Math.max(peak[i]!, cap[i + 1]!);
  }
  // One that loses speed over its whole length keeps below the last top, and
  // from there to the end of such a row the speed never rises.
  const gain = (m: Move) => 2 * m.accel * m.length;
  const starts = limit(gain);
  for (let i = 1; i < n; i++) {
    if (smooth[i + 1]! + moves[i]!.smooth2 <= smooth[i]! + 1e-9) cap[i] = Math.min(starts[i]!, cap[i - 1]!);
  }
  const v2 = moves.map((m, i) => Math.min(m.corner2, cap[i]!, i ? cap[i - 1]! : 0));
  v2.push(0);
  for (let i = 0; i < n; i++) v2[i + 1] = Math.min(v2[i + 1]!, v2[i]! + gain(moves[i]!));
  for (let i = n - 1; i >= 0; i--) v2[i] = Math.min(v2[i]!, v2[i + 1]! + gain(moves[i]!));
  let t = 0;
  return moves.map((move, i) => {
    const [start2, end2] = [v2[i]!, v2[i + 1]!];
    const top2 = Math.min(move.cruise2, cap[i]!, (start2 + end2 + gain(move)) / 2);
    const out = { move, t, start2, top2, end2 };
    t += duration(out);
    return out;
  });
}

function phases(p: Timed): { up: number; hold: number; down: number; v0: number; v: number } {
  const [v0, v, v1] = [Math.sqrt(p.start2), Math.sqrt(p.top2), Math.sqrt(p.end2)];
  const a = p.move.accel;
  const ramps = (2 * p.top2 - p.start2 - p.end2) / (2 * a);
  return { up: (v - v0) / a, hold: Math.max(0, p.move.length - ramps) / v, down: (v - v1) / a, v0, v };
}

function duration(p: Timed): number {
  const { up, hold, down } = phases(p);
  return up + hold + down;
}

/** Way along the move and speed, `s` seconds after its start. */
function along(p: Timed, s: number): [way: number, speed: number] {
  const { up, hold, v0, v } = phases(p);
  const a = p.move.accel;
  if (s < up) return [(v0 + (a * s) / 2) * s, v0 + a * s];
  const d = ((v0 + v) / 2) * up;
  if (s < up + hold) return [d + v * (s - up), v];
  const r = s - up - hold;
  return [Math.min(p.move.length, d + v * hold + (v - (a * r) / 2) * r), Math.max(0, v - a * r)];
}

/** MZV: three pulses over 3/4 of a damped period, centred on the moment 0. */
export function mzv(hz: number, damping: number): { t: number; a: number }[] {
  if (hz === 0) return [{ t: 0, a: 1 }];
  const root = Math.sqrt(1 - damping * damping);
  const period = 1 / (hz * root);
  // Decay of the vibration between two pulses.
  const k = Math.exp((-0.75 * damping * Math.PI) / root);
  const a = [1 - Math.SQRT1_2, (Math.SQRT2 - 1) * k, (1 - Math.SQRT1_2) * k * k];
  const sum = a[0]! + a[1]! + a[2]!;
  const mean = (a[1]! * 0.375 + a[2]! * 0.75) / sum;
  return a.map((w, i) => ({ t: (i * 0.375 - mean) * period, a: w / sum }));
}

/** Samples of the expected motion, `step` seconds apart. */
export interface Motion {
  step: number;
  n: number;
  x: Float64Array;
  y: Float64Array;
  z: Float64Array;
  e: Float64Array;
  /** Index of the planned move at each sample. */
  move: Uint32Array;
}

/** `lead` seconds of standstill come before the first move and after the last. */
export function expectedMotion(plan: readonly Timed[], limits: MachineLimits, step = 0.00025, lead = 0.1): Motion {
  const last = plan.at(-1);
  if (!last) throw new Error('the G-code moves nothing');
  const n = Math.ceil((last.t + duration(last) + 2 * lead) / step) + 1;
  const raw = [0, 1, 2, 3].map(() => new Float64Array(n)) as [Float64Array, Float64Array, Float64Array, Float64Array];
  const move = new Uint32Array(n);
  let [k, done] = [0, 0];
  for (let i = 0; i < n; i++) {
    const t = i * step - lead;
    while (k + 1 < plan.length && plan[k + 1]!.t <= t) done += plan[k++]!.move.e;
    const p = plan[k]!;
    const m = p.move;
    const [way, speed] = t < p.t ? [0, 0] : t >= p.t + duration(p) ? [m.length, 0] : along(p, t - p.t);
    const f = way / m.length;
    for (let a = 0; a < 3; a++) raw[a]![i] = m.from[a]! + (m.to[a]! - m.from[a]!) * f;
    // Pressure advance acts on moves that print, not on a retraction.
    const prints = m.e > 0 && (m.to[0] !== m.from[0] || m.to[1] !== m.from[1]);
    raw[3][i] = done + m.e * f + (prints ? m.advance * speed * (m.e / m.length) : 0);
    move[i] = k;
  }
  const shape = (src: Float64Array, pulses: { t: number; a: number }[]) => src.map((_, i) => {
    let sum = 0;
    for (const p of pulses) {
      const at = Math.min(n - 1, Math.max(0, i - p.t / step));
      const j = Math.min(n - 2, Math.floor(at));
      sum += p.a * (src[j]! + (src[j + 1]! - src[j]!) * (at - j));
    }
    return sum;
  });
  const half = Math.round(limits.smoothTime / 2 / step);
  const window = Array.from({ length: 2 * half + 1 }, (_, i) => half - Math.abs(i - half));
  const weight = window.reduce((a, b) => a + b, 0);
  const e = half < 1 ? raw[3] : raw[3].map((_, i) => {
    let sum = 0;
    for (let j = 0; j < window.length; j++) sum += window[j]! * raw[3][Math.min(n - 1, Math.max(0, i + j - half))]!;
    return sum / weight;
  });
  return {
    step, n, move, z: raw[2], e,
    x: shape(raw[0], mzv(limits.shaperHz[0], limits.dampingRatio[0])),
    y: shape(raw[1], mzv(limits.shaperHz[1], limits.dampingRatio[1])),
  };
}
