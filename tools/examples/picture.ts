// Draws a finished print from its G-code, bead by bead, under the light of a
// whole sky and one lamp. For the page and for the display of the printer.
// SPDX-License-Identifier: GPL-2.0-or-later

import { deflateSync, crc32 } from 'node:zlib';
import type { Segment } from '../verify/compare-path.ts';
import { type P3, TAU } from './mesh.ts';

export interface Picture { width: number; height: number; /** Red, green, blue, alpha of each pixel. */ rgba: Uint8ClampedArray }

/** --fill in web/src/styles/tokens.css, the yellow filament, and what it is in the shade. */
const PLASTIC = [0xe3, 0xd5, 0x1c] as const;
const SHADE = [0xd2, 0xa0, 0x10] as const;
const FILAMENT_AREA = Math.PI * 0.875 ** 2;
/** Corners of a bead's cross-section, half width and height from its middle. */
const SIDES = 8;
const SKY = 56;
const LAMP = 12;
/** Points in a millimetre for what is not in the picture itself, and the most in each direction. */
const COARSE = 9;
const MOST = 800;
/** Share of the light on a level surface in the open. */
const FROM_LAMP = 0.5;
/** What comes back from the ground and from the part itself. */
const AROUND = 0.26;

const cross = (a: P3, b: P3): P3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: P3): P3 => { const l = Math.hypot(...a); return [a[0] / l, a[1] / l, a[2] / l]; };

/** Round ends, so that corners are closed: how far from the end, and how wide. */
const ROUND = [[-0.45, 0.35], [-0.25, 0.85], [0, 1], [0, 1], [0.25, 0.85], [0.45, 0.35]] as const;
const PLAIN = [[-0.3, 0.85], [0.3, 0.85]] as const;

/** Nine numbers for each triangle. `plain`: boxes a little smaller than the beads, which is enough to throw shadows. */
function beads(lines: readonly Segment[], plain: boolean): Float32Array {
  const [ends, sides] = [plain ? PLAIN : ROUND, plain ? 4 : SIDES];
  const tops = [...new Set(lines.map((s) => s.layer))].map((l) => lines.find((s) => s.layer === l)!.z1);
  const out: number[] = [];
  for (const s of lines) {
    const h = Math.min(0.3, s.z1 - (tops[s.layer - 1] ?? 0)) || 0.2;
    const [dx, dy] = [s.x1 - s.x0, s.y1 - s.y0];
    const long = Math.hypot(dx, dy);
    const w = Math.min(0.9, (s.eMm * FILAMENT_AREA) / long / h + h * (1 - Math.PI / 4));
    const [ux, uy] = [dx / long, dy / long];
    const rings = ends.map(([off, k], i) => {
      const first = i < ends.length / 2;
      const at = (first ? 0 : long) + off * w;
      const [cx, cy, cz] = [s.x0 + ux * at, s.y0 + uy * at, (first ? s.z0 : s.z1) - h / 2];
      return Array.from({ length: sides }, (_, j): P3 => {
        const a = ((j + 0.5) / sides) * TAU;
        // Flat above and below, where it lies on its neighbours.
        const [side, up] = [Math.cos(a) * 1.08 * k * w / 2, Math.max(-1, Math.min(1, Math.sin(a) * 1.2)) * (h / 2)];
        return [cx - uy * side, cy + ux * side, cz + up];
      });
    });
    for (let r = 1; r < rings.length; r++) for (let j = 0; j < sides; j++) {
      const k = (j + 1) % sides;
      const [a, b, c, d] = [rings[r - 1]![j]!, rings[r]![j]!, rings[r]![k]!, rings[r - 1]![k]!];
      out.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
  }
  return new Float32Array(out);
}

/** Where a parallel view puts a point: right, down and towards the eye. */
interface View { right: P3; up: P3; eye: P3; scale: number; cx: number; cy: number; width: number; height: number }

function viewFrom(eye: P3, tris: Float32Array, width: number, height: number, fill: number): View {
  const right = unit(cross([0, 0, 1], eye));
  const up = cross(eye, right);
  let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
  for (let i = 0; i < tris.length; i += 3) {
    const x = tris[i]! * right[0] + tris[i + 1]! * right[1] + tris[i + 2]! * right[2];
    const y = tris[i]! * up[0] + tris[i + 1]! * up[1] + tris[i + 2]! * up[2];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const scale = fill * Math.min(width / (x1 - x0), height / (y1 - y0));
  return { right, up, eye, scale, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, width, height };
}

/** The nearest surface at each point: how near, and which triangle. */
function draw(tris: Float32Array, v: View): { near: Float32Array; which: Int32Array } {
  const { width, height, scale } = v;
  const near = new Float32Array(width * height).fill(-Infinity);
  const which = new Int32Array(width * height).fill(-1);
  const [rx, ry, rz] = v.right.map((n) => n * scale) as [number, number, number];
  const [ux, uy, uz] = v.up.map((n) => n * scale) as [number, number, number];
  const [ox, oy] = [width / 2 - v.cx * scale, height / 2 + v.cy * scale];
  const [ex, ey, ez] = v.eye;
  for (let i = 0; i < tris.length; i += 9) {
    // Written out: this runs a hundred million times.
    const a0 = tris[i]!, a1 = tris[i + 1]!, a2 = tris[i + 2]!, b0 = tris[i + 3]!, b1 = tris[i + 4]!, b2 = tris[i + 5]!, c0 = tris[i + 6]!, c1 = tris[i + 7]!, c2 = tris[i + 8]!;
    const ax = ox + a0 * rx + a1 * ry + a2 * rz, ay = oy - a0 * ux - a1 * uy - a2 * uz;
    const bx = ox + b0 * rx + b1 * ry + b2 * rz, by = oy - b0 * ux - b1 * uy - b2 * uz;
    const cx = ox + c0 * rx + c1 * ry + c2 * rz, cy = oy - c0 * ux - c1 * uy - c2 * uz;
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    // On the screen Y runs down, so what faces the eye runs the other way.
    if (area >= 0) continue;
    const da = a0 * ex + a1 * ey + a2 * ez, db = b0 * ex + b1 * ey + b2 * ez, dc = c0 * ex + c1 * ey + c2 * ez;
    const px0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5)), px1 = Math.min(width - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
    const py0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 0.5)), py1 = Math.min(height - 1, Math.floor(Math.max(ay, by, cy) - 0.5));
    for (let py = py0; py <= py1; py++) for (let px = px0; px <= px1; px++) {
      const qx = px + 0.5, qy = py + 0.5;
      const wa = ((bx - qx) * (cy - qy) - (by - qy) * (cx - qx)) / area;
      const wb = ((cx - qx) * (ay - qy) - (cy - qy) * (ax - qx)) / area;
      const wc = 1 - wa - wb;
      if (wa < 0 || wb < 0 || wc < 0) continue;
      const depth = wa * da + wb * db + wc * dc;
      const at = py * width + px;
      if (depth > near[at]!) {
        near[at] = depth;
        which[at] = i;
      }
    }
  }
  return { near, which };
}

/** Even over the half sphere, the same each time. */
const sky = (n: number): P3[] => Array.from({ length: n }, (_, i) => {
  const [z, a] = [(i + 0.5) / n, i * TAU * 0.618034];
  const r = Math.sqrt(1 - z * z);
  return [r * Math.cos(a), r * Math.sin(a), z];
});

/** What a light sees from there. */
function mapFrom(dir: P3, tris: Float32Array): { view: View } & ReturnType<typeof draw> {
  const one = viewFrom(dir, tris, 1, 1, 0.98);
  const size = Math.min(MOST, Math.ceil(COARSE / one.scale));
  const view = { ...one, scale: one.scale * size, width: size, height: size };
  return { view, ...draw(tris, view) };
}

const linear = (c: number): number => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
const encoded = (v: number): number => 255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.min(1, v) ** (1 / 2.4) - 0.055);

/** Without the beads that nobody can see from anywhere, for example the filling. With the boxes of the others. */
function seen(lines: readonly Segment[]): { lines: Segment[]; tris: Float32Array } {
  const all = beads(lines, true);
  const each = all.length / lines.length;
  const found = new Uint8Array(lines.length);
  for (const dir of sky(24)) for (const i of mapFrom(dir, all).which) if (i >= 0) found[Math.floor(i / each)] = 1;
  const left = lines.filter((_, i) => found[i] === 1);
  return { lines: left, tris: beads(left, true) };
}

export function picture(lines: readonly Segment[], { turn, up }: { turn: number; up: number }, width: number, height: number): Picture {
  const boxes = seen(lines);
  const tris = beads(boxes.lines, false);
  const [a, e] = [(turn / 360) * TAU, (up / 360) * TAU];
  // From the front right, where the visitor stands.
  const eye: P3 = [Math.sin(a) * Math.cos(e), -Math.cos(a) * Math.cos(e), Math.sin(e)];
  const whole = viewFrom(eye, tris, width, height, 0.9);
  // Points in each direction that make one pixel. A bead is 0.45 mm wide and has to be told from the next.
  const fine = whole.scale < 2 ? 8 : 4;
  const v = viewFrom(eye, tris, width * fine, height * fine, 0.9);
  const { near, which } = draw(tris, v);
  const n = near.length;
  const [px, py, pz, nx, ny, nz] = Array.from({ length: 6 }, () => new Float32Array(n)) as [Float32Array, Float32Array, Float32Array, Float32Array, Float32Array, Float32Array];
  for (let i = 0; i < n; i++) {
    const [sx, sy] = [((i % v.width) + 0.5 - v.width / 2) / v.scale + v.cx, (v.height / 2 - Math.floor(i / v.width) - 0.5) / v.scale + v.cy];
    const t = which[i]!;
    let normal: P3 = [0, 0, 1];
    // Beside the part lies the bed at height 0.
    let depth = near[i]!;
    if (t < 0) depth = -(sx * v.right[2] + sy * v.up[2]) / eye[2];
    else {
      const p = (k: number): P3 => [tris[t + k]!, tris[t + k + 1]!, tris[t + k + 2]!];
      const [q0, q1, q2] = [p(0), p(3), p(6)];
      normal = unit(cross([q1[0] - q0[0], q1[1] - q0[1], q1[2] - q0[2]], [q2[0] - q0[0], q2[1] - q0[1], q2[2] - q0[2]]));
    }
    [px[i], py[i], pz[i]] = [0, 1, 2].map((k) => sx * v.right[k]! + sy * v.up[k]! + depth * eye[k]!) as [number, number, number];
    [nx[i], ny[i], nz[i]] = normal;
  }
  const light = new Float32Array(n);
  /** Without the lamp, for the ground: its shadow would be longer than the picture. */
  const open = new Float32Array(n);
  const shine = new Float32Array(n);
  const lamp = unit([eye[0] * 0.35 - eye[1] * -0.75, eye[1] * 0.6 + eye[0] * -0.75, 1.05]);
  const lamps = sky(LAMP).map((s): P3 => unit([lamp[0] + s[0] * 0.12, lamp[1] + s[1] * 0.12, lamp[2] + s[2] * 0.12]));
  const all = [...sky(SKY).map((dir) => ({ dir, power: (2 * (1 - FROM_LAMP)) / SKY, lamp: false })), ...lamps.map((dir) => ({ dir, power: FROM_LAMP / LAMP / lamp[2], lamp: true }))];
  for (const { dir, power, lamp: isLamp } of all) {
    const { view: from, near: first } = mapFrom(dir, boxes.tris);
    const [[r0, r1, r2], [u0, u1, u2]] = [from.right, from.up];
    const half = unit([dir[0] + eye[0], dir[1] + eye[1], dir[2] + eye[2]]);
    const bias = 1.5 / from.scale + 0.04;
    for (let i = 0; i < n; i++) {
      const facing = nx[i]! * dir[0] + ny[i]! * dir[1] + nz[i]! * dir[2];
      if (facing <= 0) continue;
      const x = px[i]! + nx[i]! * bias, y = py[i]! + ny[i]! * bias, z = pz[i]! + nz[i]! * bias;
      const mx = Math.floor((x * r0 + y * r1 + z * r2 - from.cx) * from.scale + from.width / 2);
      const my = Math.floor(from.height / 2 - (x * u0 + y * u1 + z * u2 - from.cy) * from.scale);
      if (mx >= 0 && my >= 0 && mx < from.width && my < from.height && first[my * from.width + mx]! > x * dir[0] + y * dir[1] + z * dir[2] + 0.02) continue;
      light[i]! += power * facing;
      if (!isLamp) open[i]! += power * facing;
      if (isLamp) shine[i]! += (0.12 / LAMP) * Math.max(0, nx[i]! * half[0] + ny[i]! * half[1] + nz[i]! * half[2]) ** 24;
    }
  }
  const free = [...open].reduce((m, l, i) => (which[i]! < 0 ? Math.max(m, l) : m), 0) || 1;
  const [plastic, shade] = [PLASTIC.map(linear), SHADE.map(linear)];
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const sum = [0, 0, 0, 0];
    for (let k = 0; k < fine * fine; k++) {
      const i = (y * fine + Math.floor(k / fine)) * v.width + x * fine + (k % fine);
      if (which[i]! < 0) {
        // Away before the edge of the picture.
        const near = Math.min(1, 9 * Math.min(x, width - 1 - x) / width, 9 * Math.min(y, height - 1 - y) / height);
        sum[3]! += 0.6 * near * Math.max(0, 1 - open[i]! / free - 0.1);
      } else {
        const lit = Math.min(1, light[i]!);
        plastic.forEach((c, j) => { sum[j]! += Math.min(1, (c * lit + shade[j]! * (1 - lit)) * (AROUND + (1 - AROUND) * light[i]!) + shine[i]!); });
        sum[3]! += 1;
      }
    }
    const alpha = sum[3]!;
    if (alpha > 0) for (let j = 0; j < 3; j++) rgba[(y * width + x) * 4 + j] = Math.round(encoded(sum[j]! / alpha));
    rgba[(y * width + x) * 4 + 3] = Math.round((alpha / fine / fine) * 255);
  }
  return { width, height, rgba };
}

type Colour = [number, number, number, number, count: number];

/** At most `most` colours that stand for all, by halving the widest box. */
function palette(p: Picture, most: number): Colour[] {
  const seen = new Map<number, Colour>();
  for (let i = 0; i < p.rgba.length; i += 4) {
    const [r, g, b, a] = p.rgba.subarray(i, i + 4) as unknown as [number, number, number, number];
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    const c = seen.get(key);
    if (c) c[4]++;
    else seen.set(key, [r, g, b, a, 1]);
  }
  const boxes: Colour[][] = [[...seen.values()]];
  const widest = (box: Colour[]) => [0, 1, 2, 3].map((k) => ({ k, w: Math.max(...box.map((c) => c[k]!)) - Math.min(...box.map((c) => c[k]!)) })).sort((a, b) => b.w - a.w)[0]!;
  while (boxes.length < most) {
    const at = boxes.map((box, i) => ({ i, w: box.length < 2 ? 0 : widest(box).w * Math.sqrt(box.reduce((n, c) => n + c[4], 0)) })).sort((a, b) => b.w - a.w)[0]!;
    if (at.w === 0) break;
    const box = boxes[at.i]!;
    const { k } = widest(box);
    box.sort((a, b) => a[k]! - b[k]!);
    const middle = box.reduce((n, c) => n + c[4], 0) / 2;
    let [cut, n] = [0, 0];
    while (cut < box.length - 1 && n < middle) n += box[cut++]![4];
    boxes.splice(at.i, 1, box.slice(0, Math.max(1, cut)), box.slice(Math.max(1, cut)));
  }
  return boxes.map((box) => {
    const n = box.reduce((s, c) => s + c[4], 0);
    return [0, 1, 2, 3].map((k) => Math.round(box.reduce((s, c) => s + c[k]! * c[4], 0) / n)).concat(n) as Colour;
  });
}

const chunk = (type: string, data: Uint8Array): Buffer => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};

/** PNG with a palette of `colours`. */
export function png(p: Picture, colours = 128): Uint8Array {
  // Those with alpha first: tRNS ends at the last of them.
  const all = palette(p, colours).sort((a, b) => a[3] - b[3]);
  const rows = Buffer.alloc((p.width + 1) * p.height);
  for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) {
    const i = (y * p.width + x) * 4;
    let [best, least] = [0, Infinity];
    for (const [k, c] of all.entries()) {
      const d = [0, 1, 2, 3].reduce((s, j) => s + (c[j]! - p.rgba[i + j]!) ** 2, 0);
      if (d < least) [best, least] = [k, d];
    }
    rows[y * (p.width + 1) + 1 + x] = best;
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(p.width, 0);
  head.writeUInt32BE(p.height, 4);
  head.set([8, 3, 0, 0, 0], 8);
  const clear = all.filter((c) => c[3] < 255).map((c) => c[3]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('PLTE', Buffer.from(all.flatMap((c) => c.slice(0, 3)))),
    ...(clear.length > 0 ? [chunk('tRNS', Buffer.from(clear))] : []), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}
