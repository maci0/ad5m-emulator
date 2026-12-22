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
