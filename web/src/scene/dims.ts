// Shared dimensions in millimetres. The generator (model/build_printer.py)
// and the page read the same file. three.js space is x right, y up, z to the
// viewer; Klipper space is x right, y to the rear, z down with the bed.
// SPDX-License-Identifier: GPL-2.0-or-later

import raw from './model/dims.json';

export const DIMS = raw;
export const KY = raw.klipperY0;
export const NOZZLE_Y = raw.nozzleZ;

/** Millimetres of filament to cubic millimetres of plastic (1.75 mm). */
export const FILAMENT_AREA = Math.PI * 0.875 * 0.875;

/** Stock printer.base.cfg: 16 microsteps, 200 steps, rotation distances. */
export const STEPS_PER_REV = 3200;
export const ROT_XY = 40;
export const ROT_Z = 8;
export const ROT_E = 4.7;

/** Free-air speeds of fans this size, by judgement; the duty comes from the twin. */
export const FAN_RPM = { part: 7000, heatbreak: 9000, chamber: 4200, internal: 5000, external: 5000, supply: 3000 } as const;

/** Hot end temperature in °C from which a glow is drawn, well before metal glows. */
export const GLOW_FROM = 280;
