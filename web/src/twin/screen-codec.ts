// Screen updates in a trace: tiles that changed since the last recorded
// picture, or the whole picture for a keyframe (docs/trace-format.md).
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ScreenRect } from './trace-records';

const TILE = 16;

export interface FbRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Changed 16x16 tiles of `cur` against `prev`, joined into rectangles. */
export function changedRects(prev: Uint32Array, cur: Uint32Array, width: number, height: number): FbRect[] {
  const done: FbRect[] = [];
  let open: FbRect[] = [];
  for (let y = 0; y < height; y += TILE) {
    const h = Math.min(TILE, height - y);
    const row: FbRect[] = [];
    for (let x = 0; x < width; x += TILE) {
      const w = Math.min(TILE, width - x);
      let same = true;
      for (let j = y; same && j < y + h; j++) {
        for (let i = j * width + x, end = i + w; i < end; i++) {
          if (prev[i] !== cur[i]) {
            same = false;
            break;
          }
        }
      }
      if (same) continue;
      const last = row[row.length - 1];
      if (last && last.x + last.w === x) last.w += w;
      else row.push({ x, y, w, h });
    }
    // Extend a rectangle downwards while the row below has the same span.
    open = row.map((r) => {
      const above = open.find((o) => o.x === r.x && o.w === r.w);
      if (!above) {
        done.push(r);
        return r;
      }
      above.h += r.h;
      return above;
    });
  }
  return done;
}

export function drawRect(fb: Uint8ClampedArray, width: number, r: ScreenRect): void {
  for (let j = 0; j < r.h; j++) fb.set(r.rgba.subarray(j * r.w * 4, (j + 1) * r.w * 4), ((r.y + j) * width + r.x) * 4);
}
