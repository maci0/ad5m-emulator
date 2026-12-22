// The view "Print": keeps the nozzle and the layer it lays in the picture. The
// nozzle stays at one height in the machine and the part grows down from it.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Plan bounds and height of the plastic, Klipper axes in mm. */
export interface Extent {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  top: number;
}

export interface Frame {
  /** Middle of the picture in Klipper x and y, and mm above the nozzle tip. */
  x: number;
  y: number;
  up: number;
  w: number;
  h: number;
}

/** Shown above the nozzle tip: the hot end and the arch of the head around it. */
const ABOVE = 46;
/** Shown below the layer at least: the plate, or the way down to it. */
const BELOW = 34;
/** Share of half the picture's width that the nozzle may use before the view follows. */
const FREE = 0.66;
/** Time in which the view follows, s. */
const EASE = 0.7;

/** The picture that holds the plastic and leaves room around the nozzle. */
export function frameOf(e: Extent | null, nozzle: readonly [number, number, number], aspect: number, az: number): Frame {
  const down = BELOW + (e ? Math.min(e.top, 90) : 0);
  const h = ABOVE + down;
  const wide = e ? Math.max(e.x1 - e.x0, (e.y1 - e.y0) * 0.6) : 0;
  const w = Math.max(96, Math.min(170, wide * 1.35));
  let x = e ? (e.x0 + e.x1) / 2 : nozzle[0];
  let y = e ? (e.y0 + e.y1) / 2 : nozzle[1];
  // Along the picture's width, seen from `az` degrees beside the front.
  const a = (az * Math.PI) / 180;
  const [rx, ry] = [Math.cos(a), Math.sin(a)];
  const off = (nozzle[0] - x) * rx + (nozzle[1] - y) * ry;
  const room = (Math.max(w, h * aspect) / 2) * FREE;
  const over = off - Math.max(-room, Math.min(room, off));
  x += over * rx;
  y += over * ry;
  return { x, y, up: (ABOVE - down) / 2, w, h };
}

/** The largest difference between two frames, mm. */
export const apartFrom = (a: Frame, b: Frame): number => Math.max(...(['x', 'y', 'up', 'w', 'h'] as const).map((k) => Math.abs(a[k] - b[k])));

/** Moves a frame towards the wanted one; `dt` in s, Infinity to be there at once. */
export function follow(now: Frame | null, want: Frame, dt: number): Frame {
  if (!now) return want;
  // Close enough: a picture that no longer moves is not drawn again.
  if (apartFrom(now, want) < 0.05) return now;
  const k = 1 - Math.exp(-dt / EASE);
  const to = (a: number, b: number) => a + (b - a) * k;
  return { x: to(now.x, want.x), y: to(now.y, want.y), up: to(now.up, want.up), w: to(now.w, want.w), h: to(now.h, want.h) };
}
