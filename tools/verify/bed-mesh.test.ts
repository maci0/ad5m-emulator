import { describe, expect, test } from 'bun:test';
import { type BedMesh, meshHeight, meshOffset, parseMesh, splitMove } from './bed-mesh.ts';

const rows = (z: (x: number, y: number) => number, n = 5) => {
  const at = (i: number) => -100 + (200 * i) / (n - 1);
  return Array.from({ length: n }, (_, j) => Array.from({ length: n }, (_, i) => z(at(i), at(j)).toFixed(6)).join(', '));
};
const profile = (name: string, points: string[], more = '') => [
  `[bed_mesh ${name}]`, 'version = 1', 'points =', ...points.map((p) => `\t  ${p}`), `x_count = ${points[0]!.split(',').length}`, `y_count = ${points.length}`,
  'mesh_x_pps = 3', 'mesh_y_pps = 3', 'algo = bicubic', 'tension = 0.2', 'min_x = -100.0', 'max_x = 100.0', 'min_y = -100.0', 'max_y = 100.0', more,
].join('\n');
const section = '[bed_mesh]\nmove_check_distance: 8\n';
const mesh = (z: (x: number, y: number) => number, extra = ''): BedMesh => parseMesh([section + extra, profile('M', rows(z))], 'M');

describe('parseMesh', () => {
  test('rows run along Y, columns along X, and probed points keep their height', () => {
    const m = mesh((x, y) => (x === 50 && y === -50 ? 0.3 : 0));
    expect(m.rows).toHaveLength(17);
    expect(m.rows[0]).toHaveLength(17);
    expect(meshHeight(m, 50, -50)).toBeCloseTo(0.3, 9);
    expect(meshHeight(m, -50, 50)).toBeCloseTo(0, 9);
    expect(m.checkMm).toBe(8);
    expect(m.splitMm).toBe(0.025);
  });

  test('the slope at a point is the tension times the difference of its neighbours', () => {
    // From 0 to 1 with slopes 0.2 * (1 - 0) at both ends, a quarter of the way.
    const m = mesh((x) => (x > 0 ? 1 : 0));
    const t = 0.25;
    const want = 3 * t ** 2 - 2 * t ** 3 + 0.2 * (t ** 3 - 2 * t ** 2 + t) + 0.2 * (t ** 3 - t ** 2);
    expect(meshHeight(m, 12.5, 0)).toBeCloseTo(want, 9);
  });

  test('outside the mesh its edge counts', () => {
    const m = mesh((x, y) => x / 1000 + y / 500);
    expect(meshHeight(m, 150, -300)).toBeCloseTo(meshHeight(m, 100, -100), 9);
  });

  test('a profile behind #*# is read as Klipper and levelPrint.cfg write it', () => {
    const plain = profile('default', rows((x, y) => x / 1000 - y / 700));
    const saved = plain.split('\n').map((l) => `#*# ${l}`).join('\n');
    expect(parseMesh([section, saved], 'default')).toEqual(parseMesh([section, plain], 'default'));
  });

  test('a missing profile, a short row and another algorithm are refused', () => {
    expect(() => parseMesh([section], 'MESH_DATA')).toThrow('bed_mesh MESH_DATA');
    const good = rows(() => 0);
    expect(() => parseMesh([profile('M', [...good.slice(1), '0, 0'])], 'M')).toThrow('rows of');
    expect(() => parseMesh([profile('M', good, 'algo = lagrange')], 'M')).toThrow('bicubic');
  });
});

describe('meshOffset and splitMove', () => {
  test('without a fade the mesh counts at every height, with one it ends at the target', () => {
    const z = (x: number) => 0.1 + x / 1000;
    expect(meshOffset(mesh(z), 50, 0, 200)).toBeCloseTo(meshHeight(mesh(z), 50, 0), 9);
    const m = mesh(z, 'fade_start: 1\nfade_end: 3\n');
    const h = meshHeight(m, 50, 0);
    expect(m.fade!.target).toBeCloseTo(0.1, 6);
    expect(meshOffset(m, 50, 0, 1)).toBeCloseTo(h, 9);
    expect(meshOffset(m, 50, 0, 2)).toBeCloseTo((h + 0.1) / 2, 6);
    expect(meshOffset(m, 50, 0, 9)).toBeCloseTo(0.1, 6);
  });

  test('a move is split where the height has changed enough, looked at every 8 mm', () => {
    const m: BedMesh = { min: [-100, -100], max: [100, 100], rows: [[-0.2, 0.2], [-0.2, 0.2]], checkMm: 8, splitMm: 0.025, fade: null };
    // 0.002 per mm: 16 mm are 0.032, 8 mm only 0.016.
    const parts = splitMove(m, [0, 0, 0.2], [40, 0, 0.2]);
    expect(parts.map((p) => Math.round(p.f * 40))).toEqual([16, 32, 40]);
    expect(parts.map((p) => p.dz)).toEqual([0.032, 0.064, 0.08].map((v) => expect.closeTo(v, 9)));
    expect(splitMove(m, [0, 0, 0.2], [7, 0, 0.2])).toHaveLength(1);
    expect(splitMove(m, [0, 0, 0.2], [0, 90, 0.2])).toHaveLength(1);
  });
});
