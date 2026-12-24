// How the printer's fans come up to speed and run down, for picture and sound.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { FAN_RPM } from './dims';

export type FanName = keyof typeof FAN_RPM;

/** Seconds in which a rotor comes up to speed, and in which it runs down. */
export interface Inertia {
  up: number;
  down: number;
}

/** The run-up of the part fan is measured from sound, the rest is assumed. */
export const INERTIA: Readonly<Record<FanName, Inertia>> = {
  part: { up: 0.56, down: 1.3 },
  heatbreak: { up: 0.45, down: 0.9 },
  chamber: { up: 1.2, down: 2.6 },
  internal: { up: 0.5, down: 1 },
  external: { up: 0.6, down: 1.2 },
  supply: { up: 0.8, down: 1.5 },
};

/**
 * Speed of a rotor `dt` seconds later, 0 to 1, against the drag of the air:
 * d(speed)/dt = (duty² - speed²) / up. The bearing adds to the drag when it
 * runs down, so it comes to a stand.
 */
export function spin(speed: number, duty: number, r: Inertia, dt: number): number {
  const want = duty < 0.03 ? 0 : duty;
  if (want >= speed) return Math.min(want, speed + ((want * want - speed * speed + 0.002) / r.up) * dt);
  return Math.max(want, speed - ((speed * speed - want * want + 0.12 * speed + 0.01) / r.down) * dt);
}
