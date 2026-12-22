// What each part of the printer sounds like: pitch from the reported rates,
// loudness by judgement. No recordings are used.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface Voice {
  hz: number;
  /** 0 to 1. */
  gain: number;
}

const SILENT: Voice = { hz: 0, gain: 0 };

/**
 * A stepper hums at the rate its field turns: once per four full steps, which
 * are 64 counted steps (16 microsteps, stock printer.base.cfg).
 */
export function stepper(stepHz: number, amps: number, stalled: boolean): Voice {
  if (stepHz < 200 || amps <= 0) return SILENT;
  const level = (0.05 + 0.16 * Math.min(1, stepHz / 16000)) * Math.min(1, amps / 0.8);
  return { hz: Math.min(4000, stepHz / 64), gain: Math.min(1, stalled ? level * 3 + 0.1 : level) };
}

/** Blade noise: the blades pass a strut `blades` times per turn; the flow roars with the square of the speed. */
export function fan(duty: number, rpm: number, blades: number, size: number): Voice {
  if (duty < 0.03) return SILENT;
  return { hz: (blades * rpm * duty) / 60, gain: Math.min(1, duty * duty * size) };
}

/** Belts and bearings: head speed in mm/s from the step rates of the motors A and B at 80 steps/mm. */
export function headSpeed(a: number, b: number): number {
  // Rates carry no sign, so this is the speed of the faster of the two ways.
  return Math.hypot(a, b) / Math.SQRT2 / 80;
}

export function motion(speed: number): Voice {
  return { hz: 500 + Math.min(1, speed / 400) * 1500, gain: Math.min(1, (speed / 400) ** 1.5) * 0.22 };
}
