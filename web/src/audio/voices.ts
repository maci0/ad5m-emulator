// What each part of the printer sounds like, in numbers. Rates and partials
// marked "measured" are read from the spectra of recordings of a real
// Adventurer 5M and 5M Pro; docs/sound.md names them and says how. Everything
// else is by judgement. No recording is part of the page.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Partials as pairs of order and level in dB. */
type Partials = readonly (readonly [order: number, db: number])[];

export const db = (x: number): number => 10 ** (x / 20);

/** A resonance: Hz, width as Q, level. */
type Mode = readonly [hz: number, q: number, level: number];

/**
 * One period of a sum of partials, for reading with a phase of 0 to 1. The last
 * value repeats the first. `ahead` moves each partial by a part of its period.
 */
export function wave(partials: Partials, size = 2048, ahead = 0): Float32Array<ArrayBuffer> {
  const t = new Float32Array(size + 1);
  partials.forEach(([order, level], n) => {
    // Spread phases keep the peaks low.
    const from = (n * n * 0.37 + ahead) % 1;
    for (let i = 0; i <= size; i++) t[i]! += db(level) * Math.sin(2 * Math.PI * (((i * order) / size + from) % 1));
  });
  return t;
}

/**
 * Drivers: TMC2209 in SpreadCycle (stealthchop_threshold is not set). Order 1
 * is a turn of the field, four full steps; order 4 the full steps. Measured on
 * homing (250 full steps/s), on travels at 300 mm/s (1,500) and on Z at 25 mm/s
 * (625), where the half step rate of 312 Hz is the loudest.
 */
export const COIL: readonly Partials[] = [
  [[4, 0], [2, -17], [1, -23], [5, -14], [6, -13], [3, -33], [8, -30], [12, -42]],
  [[4, 0], [2, -17], [1, -23], [5, -14], [6, -13], [3, -33], [8, -30], [12, -42]],
  [[2, 0], [1, -11], [4, -19], [3, -32], [5, -36], [6, -44], [8, -44]],
  // The extruder's motor alone is in none of the recordings: taken as the others.
  [[4, 0], [2, -17], [1, -23], [5, -14], [6, -13], [3, -33], [8, -30], [12, -42]],
];
/** Steps that are lost knock once per turn of the field. */
export const STALL: Partials = [[1, 0], [2, -3], [3, -4], [4, -6], [5, -8], [6, -9], [8, -12], [10, -14], [13, -18]];

/** Sound pressure in dB(A) near the printer that a wave of effective value 1 stands for. */
const FULL = 88;
/** Effective value of a sound of `dba`. */
export const loud = (dba: number): number => db(dba - FULL);

export interface FanVoice {
  /** Part of the model where it is heard. */
  part: string;
  /** Turns per second at full duty. */
  hz: number;
  /** Partials of one turn. */
  tone: Partials;
  /** dB(A) of the tone and of the air at full speed. */
  toneDba: number;
  airDba: number;
  /** The air sounds between these, in Hz, at full speed. */
  air: readonly [low: number, high: number];
  /** Seconds in which it comes up to speed, and in which it runs down. */
  up: number;
  down: number;
  /** Inside the chamber, so door and lid dull it. */
  inside: boolean;
}

export type FanName = 'part' | 'heatbreak' | 'chamber' | 'internal' | 'external' | 'pcb' | 'supply';
export const FANS: Record<FanName, FanVoice> = {
  // 50 x 15 mm blower. Measured: 7,800 to 8,050 rpm, tones at 16, 12, 20 and 24 times the turns, run-up.
  part: {
    part: 'part_fan_rotor', hz: 131, up: 0.56, down: 1.3, inside: true, toneDba: 53, airDba: 57.5, air: [350, 2600],
    tone: [[16, 0], [12, -13], [20, -14], [24, -11], [2, -12], [8, -18], [13, -22], [14, -22], [17, -22], [18, -22], [19, -25], [28, -29], [38, -30]],
  },
  // 30 x 10 mm. Measured: 12,060 to 12,300 rpm, blade tone of 7 blades at 1,410 to 1,435 Hz.
  heatbreak: {
    part: 'hb_rotor', hz: 203, up: 0.45, down: 0.9, inside: true, toneDba: 42, airDba: 53, air: [700, 3000],
    tone: [[7, 0], [14, -4], [1, -4], [2, -18], [21, -17], [28, -20]],
  },
  // 120 x 32 mm. Measured: 2,950 rpm, tones at 24, 12, 16 and 20 times the turns; it adds the most above 3 kHz.
  chamber: {
    part: 'chamber_rotor', hz: 49.2, up: 1.2, down: 2.6, inside: true, toneDba: 45, airDba: 58.5, air: [250, 5000],
    tone: [[24, 0], [12, -2], [16, -4], [20, -10], [4, 3], [5, 3], [8, -8], [32, -9], [40, -14]],
  },
  // 40 mm fans of the two filters, both on in a stock print. Measured together: 10,020 rpm, 7 blades.
  internal: {
    part: 'internal_rotor', hz: 158, up: 0.5, down: 1, inside: true, toneDba: 34, airDba: 47, air: [450, 2800],
    tone: [[7, 0], [14, -14], [1, -16], [21, -26]],
  },
  external: {
    part: 'external_rotor', hz: 167, up: 0.6, down: 1.2, inside: false, toneDba: 38, airDba: 50, air: [450, 2800],
    tone: [[7, 0], [14, -14], [1, -16], [21, -26]],
  },
  // The fan of the mainboard is in no recording and has no rotor in the model: all of it is assumed.
  pcb: {
    part: 'mainboard', hz: 95, up: 0.6, down: 1.2, inside: false, toneDba: 33, airDba: 41, air: [300, 2500],
    tone: [[7, 0], [14, -12], [1, -10]],
  },
  // Measured in a quiet moment: 442 Hz, which is 9 blades at 2,950 rpm.
  supply: {
    part: 'psu_rotor', hz: 49.1, up: 0.8, down: 1.5, inside: false, toneDba: 30, airDba: 38, air: [200, 2000],
    tone: [[9, 0], [18, -14], [2, -6], [4, -8]],
  },
};
export const FAN_NAMES = Object.keys(FANS) as FanName[];

/**
 * A rotor against the drag of the air: d(speed)/dt = (duty² - speed²) / up.
 * Measured on the part fan: 94 % of its speed after 1 s, the last 6 % halve every 0.2 s.
 */
export function spin(speed: number, duty: number, f: FanVoice, dt: number): number {
  const want = duty < 0.03 ? 0 : duty;
  if (want >= speed) return Math.min(want, speed + ((want * want - speed * speed + 0.002) / f.up) * dt);
  return Math.max(want, speed - ((speed * speed - want * want + 0.12 * speed + 0.01) / f.down) * dt);
}

/** Tone and air as effective values: the air grows with the third power of the speed, the tone with half of that. */
export function blow(f: FanVoice, speed: number): { tone: number; air: number } {
  return { tone: loud(f.toneDba) * speed ** 1.5, air: loud(f.airDba) * speed ** 3 };
}

/**
 * Effective value of a motor's tone before the frame. Above the speed that 24 V
 * can feed, the current drops.
 */
export function hum(axis: number, fullStepHz: number, amps: number): number {
  const f = Math.abs(fullStepHz);
  if (f < 4 || amps <= 0) return 0;
  const size = [1, 1, 0.8, 0.42][axis]!;
  const start = Math.min(1, f / 60);
  const feed = 1 / Math.hypot(1, f / 2600);
  return loud(58) * size * start * feed * Math.min(1.2, amps / [0.9, 0.9, 0.6, 0.8][axis]!);
}

/**
 * Frame and sheet metal as resonances: Hz, width as Q, level (a negative one
 * is out of phase, which keeps the dips between neighbours shallow). Measured on
 * one and the same motor: homing at 250 Hz and travels at 1,500 Hz are equally
 * strong, their partials at 125 and 370 to 740 Hz within a few dB, and a travel
 * at 1,910 Hz is 12 dB weaker.
 */
export const BODY: readonly Mode[] = [
  [62, 2, 0.63], [118, 2.5, 0.8], [196, 2.5, -1.26], [282, 2.5, 1], [420, 3, -1.19], [690, 3, 1.19], [1000, 3, 1], [1430, 5.5, 1.41], [2350, 6, 0.3], [3500, 5, 0.18],
];
/** What the parts give through the air without the frame. */
export const BARE = db(-20);
/** The bed plate and its three screws, hit from above or stopped short. */
export const PLATE: readonly Mode[] = [[96, 5, 1], [172, 7, 0.7], [345, 11, 0.5], [610, 14, 0.28], [1130, 14, 0.14]];

/** The piezo buzzer is loud near 3.2 and 4.15 kHz. Measured on the start and end tunes. */
export const BUZZER: Partials = [[1, 0], [2, -2], [3, -4], [4, -6], [5, -8], [6, -10], [7, -13]];
export const PIEZO: readonly Mode[] = [[3250, 5, 1], [4150, 6, 0.9]];
