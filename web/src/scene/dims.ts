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

/**
 * Turns per minute at full duty, measured from sound on recordings of a real
 * printer. The filter fans gave one tone of 1,169 Hz together, read as 7 blades
 * at 10,020 rpm; a photo shows 5 blades, for which it would be 14,000 rpm. That
 * the internal one is slower is assumed.
 */
export const FAN_RPM = { part: 7860, heatbreak: 12180, chamber: 2952, internal: 9480, external: 10020, supply: 2946 } as const;

/** Hot end temperature in °C from which a glow is drawn, well before metal glows. */
export const GLOW_FROM = 280;
