// Angles of all shafts from motor steps and head position. Each sign follows
// from the belt, thread or strand that runs on the part; drive.test.ts compares
// them.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DIMS, STEPS_PER_REV } from './dims';

const TAU = Math.PI * 2;
/** Pitch radius of the pulleys on the Z belt (30 teeth) and of the extruder's gears, mm. */
export const Z_PULLEY = 9.55;
export const GEAR = 5.6;

export interface Turns {
  /** About the vertical, to the left as seen from above. */
  y: Readonly<Record<string, number>>;
  /** About the axis towards the viewer, to the left as seen from the front. */
  z: Readonly<Record<string, number>>;
  /** Way of the Z belt along its path, mm. */
  zBelt: number;
}

/** `x`, `y`: head position, mm; `fed`: filament taken by the extruder, mm. */
export function turns(steps: readonly number[], x: number, y: number, fed: number): Turns {
  const [a, b, z, e] = steps.map((s) => (s / STEPS_PER_REV) * TAU) as [number, number, number, number];
  const { r } = DIMS.belt;
  // Belt A runs with x + y, belt B with x - y; on the gantry only x counts.
  const [ra, rb, rx] = [(x + y) / r, (x - y) / r, x / r];
  return {
    y: {
      pulley_a: a, pulley_b: b,
      idler_fa: ra, idler_ra: ra, idler_fb: rb, idler_rb: rb,
      idler_xla: -rx, idler_xrb: -rx, idler_xra: rx, idler_xlb: rx,
      // To the left, a right-hand thread takes its nut down, which is positive Z.
      zscrew_0: z, zscrew_1: z, zscrew_2: z, zmotor_pulley: z,
    },
    z: {
      // The strand goes down between the gears. The motor's shaft turns against the driven one.
      e_shaft: e, e_gear_drive: -fed / GEAR, e_gear_idle: fed / GEAR + Math.PI / 17,
    },
    zBelt: z * Z_PULLEY,
  };
}
