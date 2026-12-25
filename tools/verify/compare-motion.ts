#!/usr/bin/env bun
// Compares a print with input shaping on against motion-model.ts: the path that
// the G-code gives after look-ahead, the same shaper and pressure advance.
// Shaping moves the real path off the G-code at corners by design; here that is
// part of the expected path, so what is left is an error of the machine.
//
// Usage: bun tools/verify/compare-motion.ts --gcode FILE --config FILE...
//        (--trace DIR | --deposits FILE) [--mesh PROFILE] [--z-offset=MM]
//        [--tol-mm 0.02]
//        [--tol-origin-mm 0.05] [--tol-ms 5] [--tol-e-mm 0.003]
//        [--json OUT.json]
//
//   --config    Klipper config files; a later one overrides an earlier one
//   --mesh      bed mesh profile in those files that the print used
//   --z-offset  SET_GCODE_OFFSET Z= at the start of the print
//   --deposits  raw Ad5mDepRecord structs, from klippy-print.ts
//
// Every record is compared, travels too. Its place on the expected path is
// looked for only within --tol-ms of its time, so a record cannot match another
// line that happens to pass nearby.
//
// Exit codes: 0 pass, 1 fail, 2 bad usage or nothing to compare.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { depositionRecords } from '../../web/src/twin/deposition-file.ts';
import { AD5M_DEP_RECORD_SIZE, Ad5mDepFlag, Ad5mDepRecordLayout as Dep } from '../../web/src/twin/layout.gen.ts';
import { parseMesh } from './bed-mesh.ts';
import { parseManifest } from '../../web/src/twin/trace-records.ts';
import { stripGxHeader } from './compare-path.ts';
import { expectedMotion, type MachineLimits, type Motion, type Move, mzv, parseConfig, parseMotion, planSpeeds, type Timed } from './motion-model.ts';

export interface Deposit {
  /** End of the record, s. */
  t: number;
  x: number;
  y: number;
  z: number;
  e: number;
  joined: boolean;
  prints: boolean;
}

export function readDeposits(raw: Uint8Array): Deposit[] {
  if (raw.length % AD5M_DEP_RECORD_SIZE) throw new Error('the deposition file is cut off');
  const v = new DataView(raw.buffer, raw.byteOffset, raw.length);
  return Array.from({ length: raw.length / AD5M_DEP_RECORD_SIZE }, (_, i) => {
    const r = i * AD5M_DEP_RECORD_SIZE;
    const flags = v.getUint16(r + Dep.flags, true);
    return {
      t: v.getUint32(r + Dep.vtime_ms, true) / 1000,
      x: v.getFloat32(r + Dep.x, true), y: v.getFloat32(r + Dep.y, true), z: v.getFloat32(r + Dep.z, true),
      e: v.getFloat32(r + Dep.e_mm, true),
      joined: (flags & Ad5mDepFlag.AD5M_DEP_DISCONTINUITY) === 0,
      prints: (flags & Ad5mDepFlag.AD5M_DEP_EXTRUDE) !== 0,
    };
  });
}

export interface MotionReport {
  pass: boolean;
  failures: string[];
  records: number;
  /**
   * Records before and after the time of the G-code, and its first and last
   * 9 ms or so, not compared.
   */
  outside: { before: number; after: number; printing: number };
  /**
   * Shift of the whole print, mm: where homing put the origin. The distances
   * below are without it.
   */
  originMm: [x: number, y: number];
  /** Distance from the expected path, mm. */
  printing: { max: number; p99: number; mean: number };
  travelling: { max: number; p99: number; mean: number };
  /** Distance of printing records from the lines of the G-code: what shaping does by design. */
  offGcode: { max: number; p99: number };
  /** Pauses found where the G-code stops the machine, ms. */
  pausesMs: number[];
  /** Clock error that added up over the print, ms. */
  driftMs: number;
  /** Difference in time between record and motion, ms. */
  lagMs: { min: number; max: number };
  /** Largest difference of the filament pushed so far, beyond `tol.ms` of timing, mm. */
  filamentMm: number;
  /** Largest difference while the extruder stands. */
  filamentAtRestMm: number;
  /** Largest difference with the timing in it, and the speed of the filament there. */
  filamentWorst: { t: number; mm: number; mmPerS: number };
  /** Largest error of height, mm. */
  heightMm: number;
  /** Expected printing way that no record covers, longest piece in mm. */
  uncoveredMm: number;
  worst: { line: number; t: number; x: number; y: number; offMm: number }[];
}

export interface MotionTolerance {
  mm: number;
  originMm: number;
  ms: number;
  eMm: number;
}

const stats = (list: number[]) => {
  const s = [...list].sort((a, b) => a - b);
  return { max: s.at(-1) ?? 0, p99: s[Math.floor(s.length * 0.99)] ?? 0, mean: s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0 };
};

/** Distance of a point from the line between two others, seen from above. */
function lineDistance(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const [dx, dy] = [bx - ax, by - ay];
  const len2 = dx * dx + dy * dy;
  const f = len2 ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
  return Math.hypot(x - ax - f * dx, y - ay - f * dy);
}

/** Standstill before the first move in the expected motion, s. */
const LEAD = 0.1;

/** A curve of the motion at time t. */
function at(m: Motion, curve: Float64Array, t: number): number {
  const i = Math.min(m.n - 1, Math.max(0, t / m.step));
  const k = Math.min(m.n - 2, Math.floor(i));
  return curve[k]! + (curve[k + 1]! - curve[k]!) * (i - k);
}

/** Mean distance of records from where the motion is at their time. */
function misfit(m: Motion, records: readonly Deposit[], shift: number): number {
  let sum = 0;
  for (const d of records) {
    const t = d.t + shift;
    sum += t < 0 || t > (m.n - 1) * m.step ? 1e3 : Math.hypot(d.x - at(m, m.x, t), d.y - at(m, m.y, t));
  }
  return records.length ? sum / records.length : 1e3;
}

/** Where the machine is every ms; it stands where no record follows for 20 ms. */
function track(records: readonly Deposit[]): (t: number, x: number, y: number) => number {
  const first = records[0]!.t;
  const n = Math.ceil((records.at(-1)!.t - first) * 1000) + 1;
  const [xs, ys] = [new Float64Array(n), new Float64Array(n)];
  for (let i = 0, k = 0; i < n; i++) {
    const t = first + i / 1000;
    while (k + 1 < records.length && records[k + 1]!.t <= t) k++;
    const [a, b] = [records[k]!, records[k + 1] ?? records[k]!];
    const f = b.t > a.t && b.t - a.t < 0.02 ? (t - a.t) / (b.t - a.t) : 0;
    [xs[i], ys[i]] = [a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f];
  }
  // Distance from a place at time t of the records.
  return (t, x, y) => {
    const i = Math.min(n - 1, Math.max(0, (t - first) * 1000));
    const k = Math.min(Math.max(0, n - 2), Math.floor(i));
    const j = Math.min(n - 1, k + 1);
    return Math.hypot(xs[k]! + (xs[j]! - xs[k]!) * (i - k) - x, ys[k]! + (ys[j]! - ys[k]!) * (i - k) - y);
  };
}

/** Value in from..to with the least cost, to 0.02 ms. */
function search(cost: (s: number) => number, from: number, to: number): number {
  const best = (a: number, b: number, by: number) => {
    let [at, least] = [a, Number.POSITIVE_INFINITY];
    for (let s = a; s <= b; s += by) {
      const c = cost(s);
      if (c < least) [at, least] = [s, c];
    }
    return at;
  };
  const coarse = best(from, to, 0.004);
  const fine = best(coarse - 0.006, coarse + 0.006, 0.0005);
  return best(fine - 0.0005, fine + 0.0005, 0.00002);
}

/** Fitting uses this much of the motion after a stop, s. */
const FIT_S = 3;
const LONGEST_PAUSE_S = 120;

/**
 * Expected motion with the pauses the machine made where the G-code stops it
 * (heating, waiting, a new pressure advance). Their length is not in the
 * G-code, so it comes from the records; everything between stops must keep its
 * planned time. Also returns the time to add to the records.
 */
export function fitPauses(plan: readonly Timed[], limits: MachineLimits, records: readonly Deposit[]): { motion: Motion; shift: number; pausesMs: number[] } {
  const stops = plan.flatMap((p, i) => (p.move.stop && i > 0 ? [i] : []));
  const starts = [0, ...stops];
  const base = expectedMotion(plan, limits, 0.00025, LEAD);
  const distance = track(records);
  let shift = 0;
  let paused = 0;
  const pausesMs: number[] = [];
  starts.forEach((k, s) => {
    const from = plan[k]!.t + LEAD;
    const end = Math.min(from + FIT_S, s + 1 < starts.length ? plan[starts[s + 1]!]!.t + LEAD : (base.n - 1) * base.step);
    // Follows the motion, not the records: a few that fit by chance are no match.
    const cost = (x: number) => {
      let [sum, n] = [0, 0];
      for (let t = from; t <= end; t += 0.01, n++) sum += distance(t - x, at(base, base.x, t), at(base, base.y, t));
      return sum / n;
    };
    if (s === 0) {
      // Record time + shift = motion time.
      shift = search(cost, from - records.at(-1)!.t, from + 0.5 - records[0]!.t);
      return;
    }
    // A pause delays the records, so less has to be added to their time.
    const x = search((p) => cost(shift - paused - p), -0.02, LONGEST_PAUSE_S);
    paused += x;
    pausesMs.push(x * 1000);
  });
  let [added, next] = [0, 0];
  const delayed = plan.map((p, i) => {
    if (stops[next] === i) added += pausesMs[next++]! / 1000;
    return { ...p, t: p.t + added };
  });
  return { motion: expectedMotion(delayed, limits, 0.00025, LEAD), shift, pausesMs };
}

/** The clocks are compared this often, s, and may differ by this much. */
const CLOCK_S = 10;
const CLOCK_PPM = 100;

/**
 * Moves the records to the time of the motion. Klipper measures the clock of
 * the controller, and its small error adds up over a print: follow it, but only
 * as far as CLOCK_PPM. A real delay is faster and stays.
 */
function toMotionTime(m: Motion, all: readonly Deposit[], shift: number): { records: Deposit[]; driftMs: number } {
  const start = all.findIndex((d) => d.t + shift >= LEAD);
  if (start < 0) throw new Error('no record falls into the time of the G-code');
  const seen = all.slice(start);
  const knots: [t: number, shift: number][] = [[seen[0]!.t, shift]];
  const step = (CLOCK_S * CLOCK_PPM) / 1e6;
  let block: Deposit[] = [];
  for (const d of seen) {
    block.push(d);
    if (d.t - block[0]!.t < CLOCK_S) continue;
    const last = knots.at(-1)![1];
    let [at, least] = [last, Number.POSITIVE_INFINITY];
    for (let k = -10; k <= 10; k++) {
      const s = last + (k / 10) * step;
      const c = misfit(m, block, s) + 1e-7 * Math.abs(k);
      if (c < least) [at, least] = [s, c];
    }
    knots.push([(block[0]!.t + d.t) / 2, at]);
    block = [];
  }
  let k = 0;
  const records = seen.map((d) => {
    while (k + 2 < knots.length && knots[k + 1]![0] < d.t) k++;
    const [a, b] = [knots[k]!, knots[k + 1] ?? knots[k]!];
    const f = b[0] > a[0] ? Math.min(1, (d.t - a[0]) / (b[0] - a[0])) : 0;
    return { ...d, t: d.t + a[1] + (b[1] - a[1]) * f };
  });
  return { records, driftMs: (knots.at(-1)![1] - shift) * 1000 };
}

/**
 * Filament pushed so far against the motion. The extruder motor hangs on the
 * second controller, whose clock Klipper misjudges by some milliseconds with the
 * stock firmware (docs/path-comparison.md), so an amount counts as right if it
 * is right within `windowS` of its time, like the position.
 */
function compareFilament(m: Motion, records: readonly Deposit[], windowS: number): { filament: number; resting: number; filamentWorst: MotionReport['filamentWorst'] } {
  const reach = Math.round(windowS / m.step);
  let pushed = 0;
  const seen = records.map((d) => {
    pushed += d.e;
    const mid = Math.min(m.n - 1, Math.max(0, Math.round(d.t / m.step)));
    const near = m.e.subarray(Math.max(0, mid - reach), mid + reach + 1);
    const [lo, hi] = [Math.min(...near), Math.max(...near)];
    return { t: d.t, pushed, lo, hi, off: pushed - at(m, m.e, d.t), rests: hi - lo < 1e-4 };
  });
  // Only differences count; take the usual one while the extruder stands.
  const still = seen.filter((s) => s.rests);
  const list = (still.length ? still : seen).map((s) => s.off).sort((a, b) => a - b);
  const usual = list[list.length >> 1]!;
  let [filament, resting] = [0, 0];
  let filamentWorst = { t: 0, mm: 0, mmPerS: 0 };
  for (const s of seen) {
    filament = Math.max(filament, s.pushed - usual - s.hi, s.lo - (s.pushed - usual));
    if (s.rests) resting = Math.max(resting, Math.abs(s.off - usual));
    if (Math.abs(s.off - usual) > Math.abs(filamentWorst.mm)) {
      filamentWorst = { t: s.t, mm: s.off - usual, mmPerS: (at(m, m.e, s.t + 0.001) - at(m, m.e, s.t - 0.001)) / 0.002 };
    }
  }
  return { filament, resting, filamentWorst };
}

export function compareMotion(gcode: string, limits: MachineLimits, all: readonly Deposit[], tol: MotionTolerance): MotionReport {
  const moves = parseMotion(gcode, limits);
  const { motion: m, shift, pausesMs } = fitPauses(planSpeeds(moves), limits, all);
  // The machine may have come from anywhere to where the G-code starts.
  const { records: seen, driftMs } = toMotionTime(m, all, shift);
  const middle = (list: number[]) => list.sort((a, b) => a - b)[list.length >> 1]!;
  const error = (axis: 'x' | 'y') => middle(seen.map((d) => d[axis] - at(m, m[axis], d.t)));
  const origin: [number, number] = [error('x'), error('y')];
  // The shaper mixes the first and last moments with the motion before and after
  // the G-code, such as homing. They are not compared.
  const edge = Math.max(...[0, 1].flatMap((a) => mzv(limits.shaperHz[a]!, limits.dampingRatio[a]!).map((p) => Math.abs(p.t))));
  const [from, to] = [LEAD + edge, (m.n - 1) * m.step - LEAD - edge];
  const records = seen.filter((d) => d.t >= from && d.t <= to).map((d) => ({ ...d, x: d.x - origin[0], y: d.y - origin[1] }));
  if (records.length === 0) throw new Error('no record falls into the time of the G-code');
  const left = [...all.slice(0, all.length - seen.length), ...seen.filter((d) => d.t < from || d.t > to)];
  const after = seen.filter((d) => d.t > to).length;
  const outside = { before: left.length - after, after, printing: left.filter((d) => d.prints).length };
  const reach = Math.round(tol.ms / 1000 / m.step);
  const off: { d: Deposit; mm: number; at: number }[] = [];
  const [printing, travelling, lines, lag]: number[][] = [[], [], [], []];
  const { filament, resting, filamentWorst } = compareFilament(m, records, tol.ms / 1000);
  let [height, uncovered, start] = [0, 0, Math.round(from / m.step)];
  records.forEach((d, i) => {
    const mid = Math.min(m.n - 1, Math.max(0, Math.round(d.t / m.step)));
    let [near, least] = [mid, Number.POSITIVE_INFINITY];
    for (let k = Math.max(0, mid - reach); k <= Math.min(m.n - 2, mid + reach); k++) {
      // At rest every moment fits; take the nearest.
      const c = lineDistance(d.x, d.y, m.x[k]!, m.y[k]!, m.x[k + 1]!, m.y[k + 1]!) + 1e-6 * Math.abs(k - mid);
      if (c < least) [near, least] = [k, c];
    }
    const mm = least;
    off.push({ d, mm, at: near });
    (d.prints ? printing : travelling)!.push(mm);
    if (d.prints) {
      const k = m.move[near]!;
      lines!.push(Math.min(...moves.slice(Math.max(0, k - 3), k + 4).map((w) => lineDistance(d.x, d.y, w.from[0], w.from[1], w.to[0], w.to[1]))));
    }
    lag!.push((near - mid) * m.step * 1000);
    height = Math.max(height, Math.abs(d.z - at(m, m.z, d.t)));
    // The way since the last record must be one the record stands for.
    if (i > 0) {
      let way = 0;
      const p = records[i - 1]!;
      const len2 = (d.x - p.x) ** 2 + (d.y - p.y) ** 2;
      for (let k = start + 1; k <= near; k++) {
        if (m.e[k]! <= m.e[k - 1]!) continue;
        const f = len2 && d.joined ? Math.min(1, Math.max(0, ((m.x[k]! - p.x) * (d.x - p.x) + (m.y[k]! - p.y) * (d.y - p.y)) / len2)) : 1;
        if (Math.hypot(p.x + f * (d.x - p.x) - m.x[k]!, p.y + f * (d.y - p.y) - m.y[k]!) > tol.mm) way += Math.hypot(m.x[k]! - m.x[k - 1]!, m.y[k]! - m.y[k - 1]!);
      }
      uncovered = Math.max(uncovered, way);
    }
    start = near;
  });
  let rest = 0;
  for (let k = start + 1; k <= to / m.step; k++) if (m.e[k]! > m.e[k - 1]!) rest += Math.hypot(m.x[k]! - m.x[k - 1]!, m.y[k]! - m.y[k - 1]!);
  uncovered = Math.max(uncovered, rest);

  const report: MotionReport = {
    pass: false, failures: [], records: records.length, outside, originMm: origin,
    printing: stats(printing!), travelling: stats(travelling!), offGcode: stats(lines!), pausesMs, driftMs,
    lagMs: { min: Math.min(...lag!), max: Math.max(...lag!) }, filamentMm: filament, filamentAtRestMm: resting, filamentWorst, heightMm: height, uncoveredMm: uncovered,
    worst: [...off].sort((a, b) => b.mm - a.mm).slice(0, 10).map(({ d, mm, at }) => ({ line: moves[m.move[at]!]!.line, t: at * m.step, x: d.x, y: d.y, offMm: mm })),
  };
  const f = report.failures;
  const worst = Math.max(report.printing.max, report.travelling.max);
  if (Math.hypot(...origin) > tol.originMm) f.push(`the whole print is ${Math.hypot(...origin).toFixed(3)} mm off, allowed ${tol.originMm}`);
  if (worst > tol.mm) f.push(`up to ${worst.toFixed(3)} mm off the expected path, allowed ${tol.mm}`);
  if (height > tol.mm) f.push(`height up to ${height.toFixed(3)} mm off, allowed ${tol.mm}`);
  if (filament > tol.eMm) f.push(`filament up to ${filament.toFixed(4)} mm off, allowed ${tol.eMm}`);
  if (uncovered > 1) f.push(`${uncovered.toFixed(1)} mm of expected printing without a record`);
  report.pass = f.length === 0;
  return report;
}

if (import.meta.main) {
  const usage = 'Usage: compare-motion.ts --gcode FILE --config FILE... (--trace DIR | --deposits FILE) [--mesh PROFILE] [--z-offset MM] [--tol-mm 0.02] [--tol-origin-mm 0.05] [--tol-ms 5] [--tol-e-mm 0.003] [--json OUT]';
  try {
    const { values: v } = parseArgs({
      options: {
        gcode: { type: 'string' }, config: { type: 'string', multiple: true }, trace: { type: 'string' }, deposits: { type: 'string' },
        'tol-mm': { type: 'string', default: '0.02' }, 'tol-origin-mm': { type: 'string', default: '0.05' }, 'tol-ms': { type: 'string', default: '5' }, 'tol-e-mm': { type: 'string', default: '0.003' }, mesh: { type: 'string' }, 'z-offset': { type: 'string', default: '0' }, json: { type: 'string' },
      },
    });
    const tol = { mm: Number(v['tol-mm']), originMm: Number(v['tol-origin-mm']), ms: Number(v['tol-ms']), eMm: Number(v['tol-e-mm']) };
    if (!v.gcode || !v.config?.length || !v.trace === !v.deposits || !Object.values(tol).every((n) => n > 0)) throw new Error(usage);
    let raw: Uint8Array;
    if (v.trace) {
      const dir = v.trace;
      const manifest = parseManifest(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
      raw = depositionRecords(manifest.chunks.map((c) => gunzipSync(readFileSync(join(dir, c.file)))));
    } else raw = readFileSync(v.deposits!);
    const records = readDeposits(raw);
    if (records.length === 0) throw new Error('there are no deposition records');
    const config = v.config.map((p) => readFileSync(p, 'utf8'));
    const zOffset = Number(v['z-offset']);
    if (!Number.isFinite(zOffset)) throw new Error(usage);
    const limits = { ...parseConfig(config), zOffset, mesh: v.mesh === undefined ? null : parseMesh(config, v.mesh) };
    const report = compareMotion(stripGxHeader(readFileSync(v.gcode)), limits, records, tol);
    const text = JSON.stringify(report, null, 2);
    if (v.json) writeFileSync(v.json, text);
    else console.log(text);
    console.error(report.pass ? 'PASS' : `FAIL: ${report.failures.join('; ')}`);
    process.exit(report.pass ? 0 : 1);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
}
