// G-code of the demo part: a twisted six-lobed column with a solid floor and
// lid, two walls and line infill. Written for this page; it is not a file
// from the printer. No homing codes: the moves spell out the start sequence.
// SPDX-License-Identifier: GPL-2.0-or-later

import { FILAMENT_AREA } from './dims';

export const DEMO = { layerHeight: 0.28, width: 0.45, layers: 190, radius: 30, points: 128 } as const;

const TAU = Math.PI * 2;

/** Wall radius in mm at angle a on layer l, for the given inset. */
function wall(a: number, l: number, inset: number): number {
  const f = l / DEMO.layers;
  return DEMO.radius + 5 * Math.sin(f * Math.PI * 1.15 + 0.25) + 3.4 * Math.cos(6 * (a - f * 1.25)) - inset;
}

function outline(l: number, inset: number): [number, number][] {
  const seam = (l / DEMO.layers) * 1.25 - 0.6 + Math.PI / 6;
  return Array.from({ length: DEMO.points }, (_, i) => {
    const a = seam + (i / DEMO.points) * TAU;
    const r = wall(a, l, inset);
    return [r * Math.cos(a), r * Math.sin(a)];
  });
}

/** Clip a line at distance d from the origin, direction angle a, to a polygon. */
function clip(poly: readonly [number, number][], a: number, d: number): [number, number][] {
  const c = Math.cos(a);
  const s = Math.sin(a);
  const hits: number[] = [];
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!;
    const q = poly[(i + 1) % poly.length]!;
    const dp = -s * p[0] + c * p[1] - d;
    const dq = -s * q[0] + c * q[1] - d;
    if (dp < 0 === dq < 0) continue;
    const f = dp / (dp - dq);
    hits.push(c * (p[0] + (q[0] - p[0]) * f) + s * (p[1] + (q[1] - p[1]) * f));
  }
  hits.sort((x, y) => x - y);
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < hits.length; i += 2) out.push([hits[i]!, hits[i + 1]!]);
  return out;
}

export function demoGcode(): string {
  const { layerHeight: h, width: w } = DEMO;
  // Volume of a bead with round ends, as filament length per millimetre.
  const perMm = ((w - h) * h + (Math.PI * h * h) / 4) / FILAMENT_AREA;
  const g: string[] = ['; Simulated demo print'];
  let x = 0;
  let y = 0;
  let e = 0;
  // SyntheticBackend reports the end of a move only if the move extrudes.
  // Travels therefore carry a trace of filament, too thin to be drawn.
  const go = (nx: number, ny: number, f: number) => {
    e += 0.0002;
    g.push(`G1 X${nx.toFixed(3)} Y${ny.toFixed(3)} E${e.toFixed(4)} F${f * 60}`);
    x = nx;
    y = ny;
  };
  const draw = (nx: number, ny: number, f: number, k = 1) => {
    e += Math.hypot(nx - x, ny - y) * perMm * k;
    g.push(`G1 X${nx.toFixed(3)} Y${ny.toFixed(3)} E${e.toFixed(4)} F${f * 60}`);
    x = nx;
    y = ny;
  };
  // Start: lift, corner, a coarse probe grid, then a purge line at the left edge.
  g.push('G1 Z12 F600');
  go(108, 108, 180);
  g.push('G1 Z4 F600');
  for (let j = 0; j < 4; j++)
    for (let i = 0; i < 4; i++) {
      go((j % 2 ? 3 - i : i) * 60 - 90, j * 60 - 90, 220);
      g.push('G1 Z0.05 F420', 'G1 Z4 F900');
    }
  go(-106, -60, 200);
  g.push(`G1 Z${h.toFixed(2)} F600`);
  draw(-106, 40, 25, 1.6);
  for (let l = 0; l < DEMO.layers; l++) {
    const solid = l < 3 || l >= DEMO.layers - 4;
    const slow = l === 0 ? 0.35 : 1;
    g.push(`G1 Z${((l + 1) * h).toFixed(3)} F900`);
    for (const [inset, f] of [[w, 130], [0, 95]] as const) {
      const ring = outline(l, inset);
      const p0 = ring[0]!;
      go(p0[0], p0[1], 280);
      for (let i = 1; i < ring.length; i++) draw(ring[i]![0], ring[i]![1], f * slow);
      draw(p0[0], p0[1], f * slow);
    }
    const poly = outline(l, w * 1.75);
    const a = l % 2 ? Math.PI / 4 : -Math.PI / 4;
    const step = solid ? w * 0.96 : 5.2;
    let flip = false;
    for (let d = -40; d <= 40; d += step) {
      for (const [t0, t1] of clip(poly, a, d)) {
        if (t1 - t0 < 0.8) continue;
        const [s0, s1] = flip ? [t1, t0] : [t0, t1];
        const at = (t: number): [number, number] => [Math.cos(a) * t - Math.sin(a) * d, Math.sin(a) * t + Math.cos(a) * d];
        const p = at(s0);
        const q = at(s1);
        go(p[0], p[1], 280);
        draw(q[0], q[1], 180 * slow);
        flip = !flip;
      }
    }
  }
  // End: lower the bed, park, and keep the part in view for a while.
  const top = DEMO.layers * h;
  g.push(`G1 Z${(top + 6).toFixed(2)} F600`);
  go(108, 108, 180);
  g.push(`G1 Z${(top + 60).toFixed(2)} F900`, `G1 Z${(top + 70).toFixed(2)} F30`, 'G1 Z20 F900');
  return g.join('\n');
}
