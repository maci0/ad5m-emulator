// The motion model against values worked out by hand, and compareMotion against
// a print made from the model with errors planted in it.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, test } from 'bun:test';
import type { BedMesh } from './bed-mesh.ts';
import { compareMotion, type Deposit, type MotionReport } from './compare-motion.ts';
import { expectedMotion, type MachineLimits, mzv, parseConfig, parseMotion, planSpeeds } from './motion-model.ts';

const CONFIG = `
[printer]
max_velocity: 600
max_accel: 20000   # comment
max_accel_to_decel: 5000
max_z_velocity: 25
max_z_accel: 500
square_corner_velocity: 25
[extruder]
nozzle_diameter: 0.4
filament_diameter: 1.75
pressure_advance: 0.035
pressure_advance_smooth_time: 0.040
[input_shaper]
shaper_type: mzv
shaper_freq_x: 45
shaper_freq_y: 46
`;
const limits = parseConfig([CONFIG, '[input_shaper]\nshaper_freq_x: 47.4\n']);

const speeds = (gcode: string, l: MachineLimits = limits) =>
  planSpeeds(parseMotion(`G1 X0 Y0 Z0 F6000\n${gcode}`, l)).map((p) => [p.start2, p.top2, p.end2].map((v) => Math.round(Math.sqrt(v) * 100) / 100));

describe('motion model', () => {
  test('a later config file overrides, and an unknown shaper is refused', () => {
    expect(limits.shaperHz).toEqual([47.4, 46]);
    expect(() => parseConfig([CONFIG.replace('type: mzv', 'type: ei')])).toThrow('ei');
    expect(() => parseConfig(['[printer]\nmax_velocity: 5'])).toThrow('max_accel');
  });

  test('a long move reaches its speed, a short one the smoothed peak', () => {
    expect(speeds('G1 X100 F6000')).toEqual([[0, 100, 0]]);
    // sqrt(5000 * 1 mm), not sqrt(20000 * 1 mm)
    expect(speeds('G1 X1 F36000')).toEqual([[0, 70.71, 0]]);
  });

  test('a retraction is smoothed with the acceleration of the G-code, where that is the lower one', () => {
    expect(speeds('G1 E0.8 F2100')).toEqual([[0, 35, 0]]);
    // sqrt(500 * 0.8 mm)
    expect(speeds('SET_VELOCITY_LIMIT ACCEL=500\nG1 E0.8 F2100')).toEqual([[0, 20, 0]]);
  });

  test('corners: the configured speed at 90 degrees, a stop on the way back, full speed straight on', () => {
    expect(speeds('G1 X50 F6000\nG1 Y50')[1]![0]).toBe(25);
    expect(speeds('G1 X50 F6000\nG1 X0')[1]![0]).toBe(0);
    expect(speeds('G1 X50 F6000\nG1 X100')[1]![0]).toBe(100);
  });

  test('a jump of the filament flow limits the corner', () => {
    // 1 mm/s of filament over a flow of 0.04 mm per mm
    expect(speeds('M83\nG1 X50 F6000\nG1 X100 E2')[1]![0]).toBe(25);
  });

  test('a move cut into pieces takes the same time as the whole', () => {
    const time = (xs: number[]) => {
      const p = planSpeeds(parseMotion(['G1 X0 Y0 Z0 F9000', 'G1 X9', ...xs.map((x) => `G1 X${x}`), 'G1 Y30'].join('\n'), { ...limits, maxAccel: 2000, maxAccelToDecel: 1000 }));
      return p.at(-1)!.t;
    };
    expect(time([17, 25, 33, 41, 43])).toBeCloseTo(time([43]), 6);
    expect(time([11, 12, 13, 14, 15])).toBeCloseTo(time([15]), 6);
  });

  test('a move that only brakes in the smoothed plan never speeds up', () => {
    // A turn of a filling: 135 and 45 degrees at the ends of 0.65 mm. sqrt(1000 * 0.65 / 2 * tan(67.5 and 22.5 degrees))
    expect(speeds('SET_VELOCITY_LIMIT ACCEL=1000 ACCEL_TO_DECEL=500\nG1 X20 Y20 F4800\nG1 X20.65\nG1 X0.65 Y0')[1]).toEqual([28.01, 28.01, 11.6]);
  });

  // From two of our example prints. The speeds are those of the look-ahead in the printer's own Klipper.
  test('through a row of braking moves the speed never rises again', () => {
    const row = 'G1 X16.32 Y-14.667 Z0\nSET_VELOCITY_LIMIT ACCEL=8000 ACCEL_TO_DECEL=4000\nG1 Y14.667 F24000\nG1 F9000\nG1 X16.292 Y14.807\nG1 X16.221 Y15.087\nG1 X16.04 Y15.463\nG1 X15.786 Y15.786\n' +
      'G1 X15.536 Y15.991\nG1 X15.255 Y16.152\nG1 X14.947 Y16.264\nG1 X14.807 Y16.292\nG1 X14.667 Y16.32';
    expect(speeds(row).slice(-6, -2)).toEqual([[113.86, 113.86, 108.81], [108.81, 108.81, 108.81], [108.81, 108.81, 99.06], [99.06, 99.06, 67.59]]);
  });

  test('where both sides of the look-ahead are equal, the last bit decides as in Klipper', () => {
    const turns = 'SET_VELOCITY_LIMIT ACCEL=1000 ACCEL_TO_DECEL=500\nG1 X74.353 Y-58.693 F4800\nG1 X58.693 Y-74.353\nG1 Y-73.703\nG1 X73.703 Y-58.693\nG1 X73.053\nG1 X58.693 Y-73.053\nG1 Y-72.403\nG1 X72.403 Y-58.693';
    expect([2, 4, 6].map((i) => speeds(turns)[i])).toEqual([[11.6, 33.31, 28.01], [11.6, 28.01, 28.01], [11.6, 28.01, 28.01]]);
  });

  test('Z limits, and a stop where the G-code waits', () => {
    expect(speeds('G1 Z20 F6000')).toEqual([[0, 25, 0]]);
    expect(speeds('G1 X50 F6000\nM400\nG1 X100')[1]![0]).toBe(0);
  });

  test('homing ends what is known of the position', () => {
    expect(speeds('G1 X50 F6000\nG28\nG1 X10\nG1 X20 Y0 Z0\nG1 X30')).toHaveLength(2);
  });

  test('a retraction between uneven places moves the extruder alone', () => {
    const moves = parseMotion('G90\nM83\nG1 X0.1 Y0.2 Z0.2 F6000\nG1 X9.413 Y-9.206 E1\nG1 E-1.2 F2400\nG1 X-8.361 Y-8.97\nG1 E1.2', limits);
    for (const m of [moves[1]!, moves[3]!]) expect(m.to).toEqual(m.from);
  });

  test('what is not modelled is refused', () => {
    for (const line of ['G2 X1 Y1 I1', 'M220 S50', 'SET_INPUT_SHAPER SHAPER_FREQ_X=0', 'G92 X0']) {
      expect(() => parseMotion(line, limits)).toThrow('not modelled');
    }
  });

  test('MZV cancels a vibration at its frequency', () => {
    const w = 2 * Math.PI * 47.4;
    const rest = (hz: number, z: number) => {
      const wd = 2 * Math.PI * 47.4 * Math.sqrt(1 - z * z);
      const [c, s] = mzv(hz, z).reduce(([a, b], p) => [a + p.a * Math.exp(z * w * p.t) * Math.cos(wd * p.t), b + p.a * Math.exp(z * w * p.t) * Math.sin(wd * p.t)], [0, 0]);
      return Math.hypot(c!, s!);
    };
    expect(rest(47.4, 0.1)).toBeLessThan(1e-9);
    expect(rest(47.4, 0)).toBeLessThan(1e-9);
    expect(rest(60, 0.1)).toBeGreaterThan(0.1);
    expect(mzv(47.4, 0.1).reduce((a, p) => a + p.a, 0)).toBeCloseTo(1, 12);
    expect(mzv(47.4, 0.1).reduce((a, p) => a + p.a * p.t, 0)).toBeCloseTo(0, 12);
  });

  test('pressure advance pushes ahead while moving and ends with the right amount', () => {
    const m = expectedMotion(planSpeeds(parseMotion('G1 X0 Y0 Z0\nM83\nG1 X100 E4 F6000', limits)), limits);
    const middle = Math.round(m.n / 2);
    // 0.035 s at 4 mm/s of filament
    expect(m.e[middle]! - (m.x[middle]! / 100) * 4).toBeCloseTo(0.14, 4);
    expect(m.e[m.n - 1]!).toBeCloseTo(4, 9);
  });
});

describe('compareMotion', () => {
  const lines = ['G90', 'M83', 'G1 X0 Y0 Z0.2 F6000', 'M400'];
  for (let i = 0; i < 12; i++) {
    const s = 10 + i;
    lines.push(`G1 X${s} Y${-s} E${s * 0.04} F9000`, `G1 X${s} Y${s} E${s * 0.07}`, `G1 X${-s} Y${s} E${s * 0.07}`, 'G1 E-0.8 F2400', `G1 X${-s} Y${-s} F18000`, 'G1 E0.8 F2400');
    if (i === 6) lines.push('SET_PRESSURE_ADVANCE ADVANCE=0.028');
  }
  const gcode = lines.join('\n');
  const tol = { mm: 0.02, originMm: 0.05, ms: 5, eMm: 0.003 };

  /** What a machine with these settings leaves, 100 records/s, 30 s into its own time; the extruder is `late` s behind. */
  function print(l = limits, text = gcode, pause = 0.04, late = 0): Deposit[] {
    const plan = planSpeeds(parseMotion(text, l));
    let added = 0;
    const m = expectedMotion(plan.map((p, i) => ({ ...p, t: p.t + (i && p.move.stop ? (added += pause) : added) })), l);
    const out: Deposit[] = [];
    for (let i = 40, last = 0; i < m.n; i += 40) {
      const e = m.e[Math.max(0, i - Math.round(late / m.step))]!;
      out.push({ t: i * m.step + 30, x: m.x[i]!, y: m.y[i]!, z: m.z[i]!, e: e - last, joined: i > 40, prints: e > last });
      last = e;
    }
    return out;
  }
  const good = print();
  const check = (records: Deposit[], t = tol): MotionReport => compareMotion(gcode, limits, records, t);

  test('a right print passes, although it is off the G-code at the corners', () => {
    const r = check(good);
    expect(r.failures).toEqual([]);
    expect(r.printing.max).toBeLessThan(0.005);
    expect(r.offGcode.max).toBeGreaterThan(0.03);
    expect(r.pausesMs).toHaveLength(1);
    expect(r.pausesMs[0]!).toBeCloseTo(40, 0);
  });

  test('the extruder may be 4 ms late, not 6, and 0.5 % too little filament fails', () => {
    const late = (s: number) => print(limits, gcode, 0.04, s);
    expect(check(late(0.004)).pass).toBe(true);
    expect(check(late(0.006)).failures.join()).toContain('filament');
    expect(check(good.map((d) => ({ ...d, e: d.e * 0.995 }))).failures.join()).toContain('filament');
  });

  describe('with a mesh and an offset', () => {
    const slope = (centre: number, fade: BedMesh['fade'] = null): BedMesh => ({
      min: [-30, -30], max: [30, 30], rows: [[-0.1, 0, 0.1], [-0.1, centre, 0.1], [-0.1, 0, 0.1]], checkMm: 8, splitMm: 0.025, fade,
    });
    const set = { ...limits, zOffset: 0.05, mesh: slope(0) };
    const printed = print(set);
    const height = (l: MachineLimits) => compareMotion(gcode, l, printed, tol).failures.join();

    test('the right mesh and offset pass', () => {
      expect(Math.max(...printed.map((d) => d.z)) - Math.min(...printed.map((d) => d.z))).toBeGreaterThan(0.1);
      expect(height(set)).toBe('');
    });

    test('a mesh ignored, one wrong point, an offset 0.03 mm off and a fade ignored fail', () => {
      expect(height({ ...set, mesh: null })).toContain('height');
      expect(height({ ...set, mesh: slope(0.1) })).toContain('height');
      expect(height({ ...set, zOffset: 0.08 })).toContain('height');
      expect(height({ ...set, mesh: slope(0, { start: 0.1, end: 0.3, target: 0 }) })).toContain('height');
    });
  });

  describe('the ends of the print', () => {
    // A file as a slicer writes it: the first move comes from anywhere, without
    // a stop after it, and the end G-code homes at once.
    const body = lines.filter((l) => l !== 'M400').join('\n');
    const file = `${body}\nG28`;
    const whole = print(limits, `G90\nG1 X60 Y-60 Z0.2 F6000\n${body}`);
    const end = whole.at(-1)!;
    // The machine stands for the last 100 ms of the motion; homing does not wait.
    const stands = whole.reduce((last, d, i) => (Math.hypot(d.x - end.x, d.y - end.y) > 1e-6 || d.e !== 0 ? i : last), 0) + 1;
    const homing = [1, 2, 3, 4, 5, 6, 7, 8].map((k) => ({ ...end, t: whole[stands]!.t + k * 0.01, x: end.x + k * k * 0.05, prints: false }));
    const printed = [...whole.slice(0, stands + 1), ...homing];
    const judge = (records: Deposit[]) => compareMotion(file, limits, records, tol);
    const change = (i: number, by: Partial<Deposit>) => printed.map((d, k) => (k === i ? { ...d, ...by } : d));

    test('an approach from anywhere and homing right after the last move pass', () => {
      const r = judge(printed);
      expect(r.failures).toEqual([]);
      expect(r.outside.after).toBeGreaterThanOrEqual(homing.length);
    });

    test('0.03 mm in one of the last or first records fails', () => {
      const r = judge(printed);
      const compared = r.outside.before + r.records - 1;
      const last = printed.reduce((k, d, i) => (d.prints && i < r.outside.before + r.records ? i : k), 0);
      expect(compared - last).toBeLessThanOrEqual(1);
      expect(judge(change(last, { x: printed[last]!.x + 0.03, y: printed[last]!.y + 0.03 })).pass).toBe(false);
      const first = r.outside.before;
      expect(judge(change(first, { x: printed[first]!.x + 0.03, y: printed[first]!.y + 0.03 })).pass).toBe(false);
      expect(judge(change(compared, { x: printed[compared]!.x + 0.03, y: printed[compared]!.y + 0.03 })).pass).toBe(false);
    });

    test('the values do not hang on where the recording starts or ends', () => {
      const want = judge(printed);
      for (const cut of [1, 3, 5, 8]) {
        for (const part of [printed.slice(cut), printed.slice(0, -cut)]) {
          const r = judge(part);
          expect(r.pass).toBe(true);
          expect(r.filamentMm).toBeCloseTo(want.filamentMm, 3);
          expect(r.printing.max).toBeCloseTo(want.printing.max, 3);
        }
      }
    });

    test('a print that stops early fails', () => {
      expect(judge(printed.slice(0, -60)).pass).toBe(false);
    });

    test('0.02 mm of filament missing in one record fails', () => {
      const i = printed.findIndex((d, k) => k > 300 && d.e > 0.02);
      const r = judge(change(i, { e: printed[i]!.e - 0.02 }));
      expect(r.failures.join()).toContain('filament');
    });
  });

  test('records outside the G-code are counted, not dropped in silence', () => {
    const last = good.at(-1)!;
    const later = [1, 2, 3].map((k) => ({ ...last, t: last.t + k, prints: true }));
    const r = check([...good, ...later]);
    const before = check(good).outside;
    expect(r.outside.after - before.after).toBe(3);
    expect(r.outside.printing - before.printing).toBe(3);
  });

  test('a clock error of 20 ppm passes, one of more than 5 ms does not', () => {
    expect(check(good.map((d) => ({ ...d, t: 30 + (d.t - 30) * 1.00002 }))).failures).toEqual([]);
    expect(check(good.map((d) => ({ ...d, t: 30 + (d.t - 30) * 1.003 }))).pass).toBe(false);
  });

  const half = good.length / 2;
  const errors: [string, () => Deposit[], RegExp][] = [
    ['no input shaping', () => print({ ...limits, shaperHz: [0, 0] }), /off the expected path/],
    ['shaping on one axis', () => print({ ...limits, shaperHz: [47.4, 0] }), /off the expected path/],
    ['another corner speed', () => print({ ...limits, squareCornerVelocity: 10 }), /off the expected path/],
    ['another pressure advance', () => print({ ...limits, pressureAdvance: 0 }), /filament/],
    ['0.1 mm of lost steps', () => good.map((d, i) => (i > half ? { ...d, x: d.x + 0.1 } : d)), /off the expected path/],
    ['1 % too large', () => good.map((d) => ({ ...d, x: d.x * 1.01 })), /off the expected path/],
    ['a wrong origin', () => good.map((d) => ({ ...d, y: d.y + 0.08 })), /whole print is 0.080 mm off/],
    ['too little filament', () => good.map((d) => ({ ...d, e: d.e * 0.98 })), /filament/],
    ['a wrong height', () => good.map((d) => ({ ...d, z: d.z + 0.1 })), /height/],
    ['a stop of 0.1 s in the middle', () => good.map((d, i) => (i > half ? { ...d, t: d.t + 0.1 } : d)), /off the expected path/],
    ['a missing side', () => good.filter((_, i) => i < 100 || i > 140), /./],
    ['the end is missing', () => good.slice(0, good.length - 60), /without a record/],
  ];
  for (const [name, records, why] of errors) {
    test(`${name} fails`, () => expect(check(records()).failures.join('; ')).toMatch(why));
  }
});
