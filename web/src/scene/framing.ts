// Where the views stand. "Print" keeps the nozzle and the layer it lays in the
// picture: the nozzle stays at one height in the machine and the part grows down
// from it. When the head has left the part, it keeps the part instead. "Printer"
// and "Exploded" fit the outline of the machine into the free part of the picture.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Vector3 } from 'three';
import { DIMS, KY, NOZZLE_Y } from './dims';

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

/**
 * Whether the head has left the part, and not for one move between two beads:
 * the view "Print" then shows the part. `idle` is the machine time since the
 * last plastic, s. No move over a part lifts the nozzle by 5 mm.
 */
export function hasLeft(e: Extent, nozzle: readonly [number, number, number], idle: number): boolean {
  const beside = Math.max(e.x0 - nozzle[0], nozzle[0] - e.x1, e.y0 - nozzle[1], nozzle[1] - e.y1);
  return (idle > 1 && nozzle[2] - e.top > 5) || (idle > 4 && beside > 40);
}

/** The picture of the whole part on the plate, which is `z` below the nozzle. */
export function frameOfPart(e: Extent, z: number): Frame {
  const wide = Math.max(e.x1 - e.x0, (e.y1 - e.y0) * 0.6);
  return { x: (e.x0 + e.x1) / 2, y: (e.y0 + e.y1) / 2, up: e.top / 2 - z, w: Math.max(96, wide * 1.35), h: Math.max(72, e.top * 1.3 + 24) };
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

/**
 * The doorway, three.js axes in mm: its plane, and what is free of the frame
 * behind the door and the posts (157 to either side and 347 high in model/build_printer.py) with
 * some room for the width of the sight.
 */
const DOORWAY = { z: -DIMS.shell.front, x: 134, top: 336 } as const;
const RAD = Math.PI / 180;

/** Distance from which a width and height are in the picture, mm. */
export function distanceFor(w: number, h: number, fov: number, aspect: number): number {
  const t = Math.tan((fov * RAD) / 2);
  return Math.max(h / 2 / t, w / 2 / (t * aspect));
}

/**
 * Turn and height of the view "Print", degrees. A narrow picture needs a camera
 * outside the machine. It then turns and sinks as far as it must to look through
 * the doorway; the front and its trim stay above the sight.
 */
export function throughDoor(f: Frame, az: number, el: number, fov: number, aspect: number): { target: [number, number, number]; az: number; el: number } {
  const target: [number, number, number] = [f.x, NOZZLE_Y + f.up, -KY - f.y];
  const d = distanceFor(f.w, f.h, fov, aspect);
  const height = Math.min(el * RAD, Math.asin(Math.min(1, Math.max(0, (DOORWAY.top - target[1]) / d))));
  // The nozzle can be nearer to the left pillar than the middle of the picture.
  const run = Math.max(1, DOORWAY.z - target[2]);
  const turn = Math.min(Math.abs(az) * RAD, Math.atan(Math.max(0, target[0] + DOORWAY.x) / run));
  return { target, az: (Math.sign(az) * turn) / RAD, el: height / RAD };
}

/** Kept free at the edges of the picture, px. */
export interface Inset {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Width of the picture below which the names of the exploded view stand above and below the parts, px. */
const NARROW = 820;
/** Height that does not hold a column of all names, px. */
export const LOW = 420;
/** Taken by the views at the left edge of a low picture, px. */
export const VIEWS = 96;

/** What lies over the picture, px from the edges: notes at the upper left, the open controls at the lower right. */
export interface Covered {
  above: number;
  below: number;
  /** Width of the controls. */
  beside: number;
  /** In place of the controls the choice of the opening page: in the middle of the lower edge, in a low, wide picture at the right. */
  middle?: boolean;
}
const NOTHING: Covered = { above: 0, below: 0, beside: 0 };
/** Width or height that is enough for the printer, px. */
const ENOUGH = 160;

/**
 * What the open controls of a phone take from the right or from below, px. They would hide
 * half of the printer, so it goes into the rest, if that is enough. Notes may lie over it
 * there: one can see through them. 0 for a larger picture.
 */
export function taken(w: number, h: number, c: Covered): { right: number; bottom: number } {
  if (c.middle ? h >= LOW || w < 480 : c.beside > w * 0.9) return { right: 0, bottom: h - c.below > ENOUGH ? c.below : 0 };
  return { right: h < LOW && w - c.beside - VIEWS > ENOUGH ? c.beside : 0, bottom: 0 };
}

/** The largest picture of the shape `aspect` in the middle of what `inset` leaves of `w` x `h`, whole px. */
export function boxOf(aspect: number, w: number, h: number, inset: Inset): { x: number; y: number; w: number; h: number } {
  const [free, high] = [Math.max(1, w - inset.left - inset.right), Math.max(1, h - inset.top - inset.bottom)];
  const width = Math.floor(Math.min(free, high * aspect));
  const height = Math.round(width / aspect);
  return { x: Math.round(inset.left + (free - width) / 2), y: Math.round(inset.top + (high - height) / 2), w: width, h: height };
}

/** Whether the picture has room for names at all. Not in the rest that `taken` leaves. */
export function hasNames(w: number, h: number, c: Covered = NOTHING): boolean {
  const t = taken(w, h, c);
  return (h >= LOW || w >= 560) && t.right + t.bottom === 0;
}

/** Whether the names stand above and below the parts: at the sides they would leave the parts of a narrow or upright picture small. */
export const inBands = (w: number, h: number): boolean => h >= LOW && (w < NARROW || w < h);

/** Room for the names of the exploded view and the note at the lower edge. */
export function nameRoom(w: number, h: number, c: Covered = NOTHING): Inset {
  const t = taken(w, h, c);
  if (t.right > 0) return { top: 10, right: t.right + 12, bottom: 10, left: VIEWS + 20 };
  if (!hasNames(w, h, c)) return { top: 10, right: 12, bottom: t.bottom + 10, left: 12 };
  if (h < LOW) return { top: 10, right: 132, bottom: 42, left: VIEWS + 132 };
  if (inBands(w, h)) return { top: 92 + c.above, right: 12, bottom: 116, left: 12 };
  return { top: 18, right: 158, bottom: 40, left: 158 };
}

/** The upper left corner that notes take, px. The outline goes below or beside them. */
export interface Notes {
  w: number;
  h: number;
  /** Share of its size that the outline keeps at least. */
  keeps: number;
}

/** Across the picture to the right and up, for a camera that looks from `az` and `el`, degrees. */
export function across(az: number, el: number): { right: Vector3; up: Vector3; back: Vector3 } {
  const [a, e] = [az * RAD, el * RAD];
  const back = new Vector3(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e));
  const right = new Vector3(Math.cos(a), 0, -Math.sin(a));
  return { right, up: new Vector3().crossVectors(back, right), back };
}

/** From which side, and into which picture. */
export interface Outlook {
  az: number;
  el: number;
  fov: number;
  w: number;
  h: number;
  inset: Inset;
  notes?: Notes;
}

/** Target and distance that put the outline of `points` in the middle of the free part, as large as it fits. */
export function fitOutline(points: readonly Vector3[], o: Outlook): { target: Vector3; distance: number } {
  const { right, up, back } = across(o.az, o.el);
  const t = Math.tan((o.fov * RAD) / 2);
  const wide = t * (o.w / o.h);
  // The free part, -1 to 1 across the picture.
  const free = { x: (o.inset.left - o.inset.right) / o.w, y: (o.inset.bottom - o.inset.top) / o.h, w: 1 - (o.inset.left + o.inset.right) / o.w, h: 1 - (o.inset.top + o.inset.bottom) / o.h };
  const n = o.notes ?? { w: 0, h: 0, keeps: 1 };
  const target = new Vector3();
  for (const p of points) target.addScaledVector(p, 1 / points.length);
  let distance = 2000;
  const q = new Vector3();
  // Perspective moves the edges a little with every step; it settles within a few.
  for (let step = 0; step < 12; step++) {
    let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const p of points) {
      q.subVectors(p, target);
      const depth = distance - q.dot(back);
      const x = q.dot(right) / (depth * wide);
      const y = q.dot(up) / (depth * t);
      [x0, x1, y0, y1] = [Math.min(x0, x), Math.max(x1, x), Math.min(y0, y), Math.max(y1, y)];
    }
    const full = Math.max((x1 - x0) / 2 / Math.max(0.1, free.w), (y1 - y0) / 2 / Math.max(0.1, free.h));
    const half = { w: (x1 - x0) / 2 / full, h: (y1 - y0) / 2 / full };
    // Where the notes end, and the sizes at which there is room below and beside them.
    const edge = { x: (2 * n.w) / o.w - 1, y: 1 - (2 * n.h) / o.h };
    const below = (edge.y - free.y + free.h) / 2 / half.h;
    const beside = n.w > 0 ? (free.x + free.w - edge.x) / 2 / half.w : 0;
    const size = Math.min(1, Math.max(n.keeps, below, beside));
    const scale = full / size;
    const down = Math.max(0, Math.min(free.h - half.h * size, free.y + half.h * size - edge.y));
    const aside = below < size && n.w > 0 ? Math.max(0, Math.min(free.w - half.w * size, edge.x + half.w * size - free.x)) : 0;
    target.addScaledVector(right, ((x0 + x1) / 2 - (free.x + aside) * scale) * distance * wide);
    target.addScaledVector(up, ((y0 + y1) / 2 - (free.y - down) * scale) * distance * t);
    distance *= scale;
  }
  return { target, distance };
}

/** The points of `all` that can lie on an outline: the outermost in many directions. */
export function outermost(all: Iterable<Vector3>, directions = 200): Vector3[] {
  const dirs = Array.from({ length: directions }, (_, i) => {
    const y = 1 - (2 * (i + 0.5)) / directions;
    const r = Math.sqrt(1 - y * y);
    return new Vector3(Math.cos(i * 2.39996) * r, y, Math.sin(i * 2.39996) * r);
  });
  const best = dirs.map(() => ({ far: -Infinity, at: new Vector3() }));
  for (const p of all) {
    dirs.forEach((d, i) => {
      const far = p.dot(d);
      const b = best[i]!;
      if (far > b.far) {
        b.far = far;
        b.at.copy(p);
      }
    });
  }
  return best.map((b) => b.at);
}
