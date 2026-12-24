// Closed surfaces for the example prints, in millimetres with Z up. Bodies may
// overlap: the slicer takes them as one.
// SPDX-License-Identifier: GPL-2.0-or-later

export type P2 = readonly [x: number, y: number];
export type P3 = readonly [x: number, y: number, z: number];
/** Corners of triangles, three each, counterclockwise seen from outside. */
export type Mesh = readonly P3[];
/** A polygon without its first corner repeated. */
export type Ring = readonly P2[];

export const TAU = 2 * Math.PI;

const area = (r: Ring): number => r.reduce((s, [x, y], i) => {
  const [u, v] = r[(i + 1) % r.length]!;
  return s + (x * v - u * y) / 2;
}, 0);
const turned = (r: Ring, left: boolean): Ring => (area(r) > 0 === left ? r : [...r].reverse());

export const circle = (r: number, n: number, [cx, cy]: P2 = [0, 0]): Ring =>
  Array.from({ length: n }, (_, i) => [cx + r * Math.cos((i / n) * TAU), cy + r * Math.sin((i / n) * TAU)] as const);

export const rect = (x0: number, y0: number, x1: number, y1: number): Ring => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

/** A rectangle with round corners of radius `r`. */
export function rounded(x0: number, y0: number, x1: number, y1: number, r: number, n = 8): Ring {
  const corner = (cx: number, cy: number, from: number): P2[] =>
    Array.from({ length: n + 1 }, (_, i) => [cx + r * Math.cos(from + (i / n) * (TAU / 4)), cy + r * Math.sin(from + (i / n) * (TAU / 4))] as const);
  return [...corner(x1 - r, y1 - r, 0), ...corner(x0 + r, y1 - r, TAU / 4), ...corner(x0 + r, y0 + r, TAU / 2), ...corner(x1 - r, y0 + r, (3 * TAU) / 4)];
}

/** A line of this width with round ends. */
export function stroke([ax, ay]: P2, [bx, by]: P2, width: number, n = 10): Ring {
  const at = Math.atan2(by - ay, bx - ax);
  const end = (cx: number, cy: number, from: number): P2[] =>
    Array.from({ length: n + 1 }, (_, i) => [cx + (width / 2) * Math.cos(from + (i / n) * (TAU / 2)), cy + (width / 2) * Math.sin(from + (i / n) * (TAU / 2))] as const);
  return [...end(bx, by, at - TAU / 4), ...end(ax, ay, at + TAU / 4)];
}

/** One polygon that runs into each hole and back. Holes do not touch each other or the outline. */
function joined(outline: Ring, holes: readonly Ring[]): Ring {
  let ring = [...turned(outline, true)];
  const right = (h: Ring) => Math.max(...h.map((p) => p[0]));
  // From the rightmost hole on, each is seen from its right.
  for (const hole of holes.map((h) => turned(h, false)).sort((a, b) => right(b) - right(a))) {
    const from = hole.findIndex((p) => p[0] === right(hole));
    const [hx, hy] = hole[from]!;
    const clear = (p: P2) => [ring, hole].every((r) => r.every((a, i) => {
      const b = r[(i + 1) % r.length]!;
      return a === p || b === p || a === hole[from] || b === hole[from] || !crosses([hx, hy], p, a, b);
    }));
    const to = ring.map((p, i) => ({ p, i, d: Math.hypot(p[0] - hx, p[1] - hy) })).sort((a, b) => a.d - b.d).find(({ p }) => clear(p));
    if (!to) throw new Error('a hole cannot be reached');
    ring = [...ring.slice(0, to.i + 1), ...hole.slice(from), ...hole.slice(0, from + 1), ...ring.slice(to.i)];
  }
  return ring;
}

const side = (a: P2, b: P2, c: P2): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const crosses = (a: P2, b: P2, c: P2, d: P2): boolean => side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;

/** Triangles of a polygon, by cutting off its ears. */
export function triangles(outline: Ring, holes: readonly Ring[] = []): [P2, P2, P2][] {
  const left = [...joined(outline, holes)];
  const out: [P2, P2, P2][] = [];
  while (left.length > 3) {
    const n = left.length;
    const ear = left.findIndex((b, i) => {
      const [a, c] = [left[(i + n - 1) % n]!, left[(i + 1) % n]!];
      if (side(a, b, c) <= 1e-12) return false;
      const same = (p: P2, q: P2) => p[0] === q[0] && p[1] === q[1];
      return left.every((p) => same(p, a) || same(p, b) || same(p, c) || side(a, b, p) < 0 || side(b, c, p) < 0 || side(c, a, p) < 0);
    });
    if (ear < 0) throw new Error('the polygon crosses itself');
    out.push([left[(ear + n - 1) % n]!, left[ear]!, left[(ear + 1) % n]!]);
    left.splice(ear, 1);
  }
  out.push([left[0]!, left[1]!, left[2]!]);
  return out;
}

/** Rings of equal length above each other, closed at both ends. */
export function loft(levels: readonly { z: number; ring: Ring }[], holes: readonly Ring[] = []): Mesh {
  const mesh: P3[] = [];
  const rings = levels.map(({ z, ring }) => ({ z, ring: turned(ring, true) }));
  const walls = (low: Ring, high: Ring, z0: number, z1: number) => low.forEach((p, i) => {
    const k = (i + 1) % low.length;
    const [a, b, c, d]: [P3, P3, P3, P3] = [[...p, z0], [...low[k]!, z0], [...high[k]!, z1], [...high[i]!, z1]];
    mesh.push(a, b, c, a, c, d);
  });
  for (const [i, high] of rings.entries()) if (i > 0) walls(rings[i - 1]!.ring, high.ring, rings[i - 1]!.z, high.z);
  const [first, last] = [rings[0]!, rings.at(-1)!];
  for (const h of holes) walls(turned(h, false), turned(h, false), first.z, last.z);
  for (const [a, b, c] of triangles(first.ring, holes)) mesh.push([...a, first.z], [...c, first.z], [...b, first.z]);
  for (const [a, b, c] of triangles(last.ring, holes)) mesh.push([...a, last.z], [...b, last.z], [...c, last.z]);
  return mesh;
}

export const prism = (ring: Ring, z0: number, z1: number, holes: readonly Ring[] = []): Mesh => loft([{ z: z0, ring }, { z: z1, ring }], holes);

/** A closed profile, radius and height, turned around the Z axis. It may touch the axis. */
export function lathe(profile: Ring, n = 48): Mesh {
  const mesh: P3[] = [];
  const at = ([r, z]: P2, i: number): P3 => [r * Math.cos(((i % n) / n) * TAU), r * Math.sin(((i % n) / n) * TAU), z];
  const ring = turned(profile, true);
  for (const [j, p] of ring.entries()) {
    const q = ring[(j + 1) % ring.length]!;
    for (let i = 0; i < n; i++) {
      if (p[0] > 0) mesh.push(at(p, i), at(p, i + 1), at(q, i + 1));
      if (q[0] > 0) mesh.push(at(p, i), at(q, i + 1), at(q, i));
    }
  }
  return mesh;
}

export const moved = (mesh: Mesh, [dx, dy, dz]: P3): Mesh => mesh.map(([x, y, z]) => [x + dx, y + dy, z + dz]);
/** The front, which looked up, now looks to -Y, and what was up in the drawing is up. */
export const upright = (mesh: Mesh): Mesh => mesh.map(([x, y, z]) => [x, -z, y]);
/** Around the Z axis. */
export const spun = (mesh: Mesh, turns: number): Mesh => {
  const [c, s] = [Math.cos(turns * TAU), Math.sin(turns * TAU)];
  return mesh.map(([x, y, z]) => [x * c - y * s, x * s + y * c, z]);
};

/** Edges that do not have exactly one partner in the other direction: none in a closed surface. */
export function openEdges(mesh: Mesh): number {
  const seen = new Map<string, number>();
  const key = (p: P3) => p.map((v) => (Math.round(v * 1e5) || 0).toString(36)).join();
  for (let i = 0; i < mesh.length; i += 3) {
    const t = [key(mesh[i]!), key(mesh[i + 1]!), key(mesh[i + 2]!)] as const;
    for (const [a, b] of [[t[0], t[1]], [t[1], t[2]], [t[2], t[0]]] as const) {
      const [name, sign] = a < b ? [`${a} ${b}`, 1] : [`${b} ${a}`, -1];
      seen.set(name, (seen.get(name) ?? 0) + sign);
    }
  }
  return [...seen.values()].filter((n) => n !== 0).length;
}

/** Volume that the surface encloses, mm³. Negative if it is inside out. */
export const volume = (mesh: Mesh): number => {
  let v = 0;
  for (let i = 0; i < mesh.length; i += 3) {
    const [a, b, c] = [mesh[i]!, mesh[i + 1]!, mesh[i + 2]!];
    v += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
  }
  return v;
};

/** Binary STL. The normals are left at zero, slicers make their own. */
export function stl(bodies: readonly Mesh[]): Uint8Array {
  const all = bodies.flat();
  const out = new DataView(new ArrayBuffer(84 + (all.length / 3) * 50));
  out.setUint32(80, all.length / 3, true);
  for (const [i, p] of all.entries()) for (const [k, v] of p.entries()) out.setFloat32(84 + Math.floor(i / 3) * 50 + 12 + (i % 3) * 12 + k * 4, v, true);
  return new Uint8Array(out.buffer);
}
