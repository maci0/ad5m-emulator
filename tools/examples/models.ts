// The example prints, each with something else to watch. All sizes in
// millimetres, the middle of the bed is 0, 0.
// SPDX-License-Identifier: GPL-2.0-or-later

import { circle, lathe, loft, type Mesh, moved, type P2, prism, rect, type Ring, rounded, spun, stroke, TAU, upright } from './mesh.ts';

export interface Example {
  /** Shown on the page. The name of the file, with a hyphen for each space. */
  name: string;
  /** What to watch. */
  line: string;
  /** Each a closed surface. They may overlap. */
  bodies: readonly Mesh[];
  /** What differs from PROCESS and FILAMENT in settings.ts. */
  process?: Readonly<Record<string, string>>;
  filament?: Readonly<Record<string, readonly string[]>>;
  /** Where the picture is taken from, degrees. */
  view: { turn: number; up: number };
}

/** A line through these points, a body for each part of it. */
const line = (points: readonly P2[], width: number, z0: number, z1: number): Mesh[] =>
  points.slice(1).map((p, i) => prism(stroke(points[i]!, p, width), z0, z1));

function snowflake(): Mesh[] {
  const [width, top] = [2, 1];
  const out = (r: number, side: number, away: number): P2 => [r + away * Math.cos(TAU / 6), side * away * Math.sin(TAU / 6)];
  const arm = [
    ...line([[0, 0], [22, 0]], width, 0, top),
    ...[[8.5, 5], [13, 6], [17.5, 3.5]].flatMap(([r, long]) => [-1, 1].flatMap((side) => line([[r!, 0], out(r!, side, long!)], width, 0, top))),
  ];
  return Array.from({ length: 6 }, (_, i) => arm.map((m) => spun(m, i / 6))).flat();
}

function squares(): Mesh[] {
  const [half, apart] = [16, 74];
  return [-1, 0, 1].flatMap((y) => [-1, 0, 1].map((x) => prism(rounded(x * apart - half, y * apart - half, x * apart + half, y * apart + half, 3), 0, 0.2)));
}

/** Letters of one outline, 10 wide and 12 high, around 0, 0. */
const X: Ring = [[-5, -6], [-2, -6], [0, -2.4], [2, -6], [5, -6], [1.6, 0], [5, 6], [2, 6], [0, 2.4], [-2, 6], [-5, 6], [-1.6, 0]];
const Y: Ring = [[-1.3, -6], [1.3, -6], [1.3, -0.8], [5, 6], [2, 6], [0, 2], [-2, 6], [-5, 6], [-1.3, -0.8]];
const Z: Ring = [[-4.5, -6], [4.5, -6], [4.5, -3.5], [-1.2, -3.5], [4.5, 3.6], [4.5, 6], [-4.5, 6], [-4.5, 3.5], [1.2, 3.5], [-4.5, -3.6]];

function cube(): Mesh[] {
  const [half, deep] = [10, 0.8];
  const plate = (letter: Ring) => prism(rect(-half, -half, half, half), half - deep, half, [letter]);
  const front = (letter: Ring) => upright(plate(letter));
  return [
    prism(rect(-half + deep, -half + deep, half - deep, half - deep), 0, 2 * half - deep),
    ...[Y, X, Y, X].map((letter, i) => moved(spun(front(letter), i / 4), [0, 0, half])),
    moved(plate(Z), [0, 0, half]),
  ];
}

function vase(): Mesh[] {
  const [height, points, levels] = [48, 24, 40];
  return [loft(Array.from({ length: levels + 1 }, (_, l) => {
    const f = l / levels;
    const belly = 15 + 7.5 * Math.sin(f * Math.PI * 1.25 + 0.35) + 3 * f ** 3;
    const ring = Array.from({ length: points }, (_, i) => {
      const [a, r] = [(i / points + f / 6) * TAU, belly * (i % 2 === 0 ? 1.08 : 0.92)];
      return [r * Math.cos(a), r * Math.sin(a)] as const;
    });
    return { z: f * height, ring };
  }))];
}

function bridges(): Mesh[] {
  const [deep, post, base, thick] = [6, 2.4, 0.8, 1];
  const arches = [10, 20, 30, 40].flatMap((span, i) => {
    const [y, top, x] = [i * deep - 2 * deep, base + 4 + 3 * i, span / 2];
    return [
      ...[-1, 1].map((s) => prism(rect(Math.min(s * x, s * (x + post)), y, Math.max(s * x, s * (x + post)), y + deep - 0.6), 0, top + thick)),
      prism(rect(-x - post, y, x + post, y + deep - 0.6), top, top + thick),
    ];
  });
  return [prism(rounded(-25, -15, 25, 15, 3), 0, base), ...arches];
}

/** Two leaves on five knuckles. A cone at the end of each sits in a hollow of the next. */
function hinge(): Mesh[] {
  const [radius, long, gap, wide, thick] = [4.2, 7, 0.4, 24, 3.2];
  const [cone, foot, tip] = [2.2, 2.9, 0.8];
  const pitch = long + gap;
  // In the drawing the axis is Z.
  const knuckle = (first: boolean, last: boolean): Mesh => {
    const wider = gap * Math.SQRT2;
    const low: P2[] = first ? [[0, 0]] : [[0, cone + gap], [tip + wider / 2, cone + gap], [foot + wider / 2, 0]];
    const high: P2[] = last ? [[0, long]] : [[foot, long], [tip, long + cone], [0, long + cone]];
    return lathe([...low, [radius, 0], [radius, long], ...high], 32);
  };
  const all = Array.from({ length: 5 }, (_, i) => {
    const from = i * pitch - 2.5 * pitch + gap / 2;
    // The leaf is held outside of the hollow.
    const [x0, x1] = [3.55, radius + gap + 1];
    const holder = prism(i % 2 === 0 ? rect(x0, -from - long, x1, -from) : rect(-x1, -from - long, -x0, -from), 0, thick);
    return [moved(upright(knuckle(i === 0, i === 4)), [0, -from, radius]), holder];
  }).flat();
  const y = 2.5 * pitch - gap / 2;
  const leaf = (s: number) => prism(rounded(Math.min(s * (radius + gap), s * wide), -y, Math.max(s * (radius + gap), s * wide), y, 1), 0, thick,
    [-1, 1].map((k) => circle(2, 24, [s * 15.5, k * 10])));
  return [...all, leaf(1), leaf(-1)];
}

function plate(): Mesh[] {
  const [low, top, width] = [2, 3.8, 2.4];
  const letters: P2[][][] = [
    [[[-4.4, -6], [0, 6], [4.4, -6]], [[-2.9, -2.2], [2.9, -2.2]]],
    [[[-4, -6], [-4, 6], [0, 6], [3, 4.6], [4, 2], [4, -2], [3, -4.6], [0, -6], [-4, -6]]],
    [[[3.8, 6], [-3.4, 6], [-3.8, 0.8], [0.8, 1.2], [3.4, -0.4], [4, -2.6], [3, -5], [0.4, -6], [-2.4, -5.8], [-4, -4.4]]],
    [[[-5, -6], [-5, 6], [0, -1.4], [5, 6], [5, -6]]],
  ];
  const at = [-17.5, -3, 11, 26.2];
  return [
    prism(rounded(-34, -11, 35, 11, 4), 0, low, [circle(2.2, 24, [-28.5, 0])]),
    ...letters.flatMap((parts, i) => parts.flatMap((points) => line(points.map(([x, y]) => [x + at[i]!, y] as const), width, 0, top))),
  ];
}

/** This printer, a twelfth as large, at work. */
function printer(): Mesh[] {
  const [half, wall, height] = [20, 2, 46];
  const [low, top] = [8, 34];
  const outside = rounded(-half, -half, half, half, 3);
  const inside = rounded(-half + wall, -half + wall, half - wall, half - wall, 1.4);
  const door = 14.5;
  // The walls behind the open door: the outline from one side of it to the other, and back along the inside.
  const start = outside.findIndex(([x, y]) => y < -half + 3.1 && x > door);
  const open: Ring = [[door, -half], ...outside.slice(start), ...outside.slice(0, start), [-door, -half], [-door, -half + wall], [-half + wall, -half + wall], [-half + wall, half - wall],
    [half - wall, half - wall], [half - wall, -half + wall], [door, -half + wall]];
  const block = (w: number, d: number, z0: number, z1: number, at: P2 = [0, 0]) => prism(rect(at[0] - w / 2, at[1] - d / 2, at[0] + w / 2, at[1] + d / 2), z0, z1);
  const square = (s: number): Ring => rect(-s / 2, -s / 2, s / 2, s / 2);
  return [
    prism(outside, 0, 4),
    prism(outside, 3, low, [inside]),
    prism(open, low - 1, top + 1),
    prism(outside, top, height, [inside]),
    // Head of the case, with the display and the power button let in.
    prism(rect(-half + wall / 2, -half + 0.8, half - wall / 2, -half + 7), top, height - 1),
    moved(upright(prism(rounded(-14, 36, 14, 43, 0.4), 0, 0.5, [rect(-1, 37.4, 8.4, 42), circle(1.3, 16, [11.2, 39.7])])), [0, -half, 0]),
    prism(outside, height - 2, height),
    // Its bed, a small cube on it, and the head that prints it.
    loft([{ z: 3, ring: square(8) }, { z: 11, ring: square(23) }, { z: 12.6, ring: square(23) }]),
    block(6, 6, 12, 18.6),
    loft([{ z: 18.4, ring: square(1.6) }, { z: 22.4, ring: square(8) }, { z: 29, ring: square(8) }]),
    block(2 * (half - wall / 2), 2.4, 24.4, 27),
  ].map((body) => body.map(([x, y, z]) => [x * 0.86, y * 0.86, z * 0.86]));
}

export const EXAMPLES: readonly Example[] = [
  { name: 'Snowflake', line: 'The quick one: short, fast strokes in five layers.', bodies: snowflake(), view: { turn: 20, up: 58 } },
  { name: 'First layer', line: 'One layer over the whole bed. Watch from above.', bodies: squares(), view: { turn: 12, up: 50 } },
  { name: 'Name plate', line: 'The plate first, then only the letters.', bodies: plate(), view: { turn: 14, up: 52 } },
  { name: 'Cube', line: 'The classic of 20 mm: walls, filling, lid.', bodies: cube(), view: { turn: 36, up: 30 } },
  {
    name: 'Vase', line: 'One line without an end. The nozzle never stops.', bodies: vase(), view: { turn: 20, up: 24 },
    process: { spiral_mode: '1', wall_loops: '1', top_shell_layers: '0', sparse_infill_density: '0%', layer_height: '0.3', outer_wall_line_width: '0.6' },
    filament: { slow_down_layer_time: ['3'] },
  },
  { name: 'Bridges', line: 'Four spans in the air, the longest 40 mm.', bodies: bridges(), view: { turn: 28, up: 24 } },
  { name: 'Hinge', line: 'Two leaves in one print. It moves at once.', bodies: hinge(), view: { turn: 30, up: 40 } },
  { name: 'Small printer', line: 'The printer prints itself, and that one prints too.', bodies: printer(), view: { turn: 26, up: 18 } },
];
