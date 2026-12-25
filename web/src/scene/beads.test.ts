// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { PrintGrowth } from './beads';

/** Squares of 20 mm, one per layer of 0.4 mm, each side 1 s long. */
function squares(layers: number, keeps = false) {
  const g = new PrintGrowth();
  g.keeps = keeps;
  const f32: number[] = [];
  const meta: number[] = [];
  const tEnd: number[] = [];
  let t = 100;
  const put = (x: number, y: number, z: number, e: number) => {
    t += 1;
    f32.push(x, y, z, e, 1, 200);
    meta.push(e > 0 ? 1 : 0);
    tEnd.push(t);
  };
  for (let l = 1; l <= layers; l++) {
    const z = l * 0.4;
    put(-10, -10, z, 0);
    for (const [x, y] of [[10, -10], [10, 10], [-10, 10], [-10, -10]] as const) put(x, y, z, 1.4);
  }
  g.add({ count: meta.length, f32: new Float32Array(f32), meta: new Uint32Array(meta), tEnd: new Float64Array(tEnd) });
  return { g, end: t };
}
const camera = new THREE.PerspectiveCamera();
const shift = (g: PrintGrowth) => (g as unknown as { uniforms: { uShift: { value: THREE.Vector4 }; uLoose: { value: THREE.Vector3 } } }).uniforms;

describe('PrintGrowth', () => {
  test('a kept print is put back with its times moved to now', () => {
    const { g, end } = squares(5, true);
    const kept = g.kept()!;
    const h = new PrintGrowth();
    h.keeps = true;
    h.restore(kept, 1000);
    expect(h.records).toBe(g.records);
    expect(h.layers.map((l) => l.z)).toEqual(g.layers.map((l) => l.z));
    expect(h.layers[1]!.tEnd - g.layers[1]!.tEnd).toBeCloseTo(1000 - end, 6);
    // Saved again, it is still whole.
    expect(h.kept()!.count).toBe(kept.count);
    h.clear();
    expect(h.kept()).toBeNull();
    expect(squares(2).g.kept()).toBeNull();
  });

  test('of two prints only the second is kept', () => {
    const { g } = squares(10, true);
    const first = g.kept()!.count;
    // In one batch: the end of the first print and the start of the next.
    const row = (x: number, z: number, e: number) => [x, 0, z, e, 1, 200];
    g.add({ count: 4, f32: new Float32Array([row(0, 4, 0), row(-10, 0.4, 0), row(10, 0.4, 1.4), row(-10, 0.4, 1.4)].flat()), meta: new Uint32Array([0, 0, 1, 1]), tEnd: new Float64Array([200, 201, 202, 203]) });
    expect(first).toBe(50);
    const kept = g.kept()!;
    expect([...kept.tEnd]).toEqual([201, 202, 203]);
    const h = new PrintGrowth();
    h.restore(kept, 300);
    expect(h.records).toBe(2);
  });

  test('gives the place of the nozzle at a past time', () => {
    const { g } = squares(5);
    expect(g.layers).toHaveLength(5);
    const at: [number, number, number] = [0, 0, 0];
    // Third layer: its travel ends at 111 s, half of its first side is laid at 111.5 s.
    expect(g.pose(111.5, at)).toBe(true);
    expect(at[0]).toBeCloseTo(0, 4);
    expect(at[1]).toBeCloseTo(-10, 4);
    expect(at[2]).toBeCloseTo(1.2, 4);
    g.pose(g.layers[1]!.tEnd, at);
    expect(at[2]).toBeCloseTo(0.8, 4);
    expect(new PrintGrowth().pose(1, at)).toBe(false);
  });

  /** Lays beads one after the other, each 1 s long: from, to, height. */
  const lay = (g: PrintGrowth, t: number, ...beads: [number, number, number, number, number][]) => {
    for (const [ax, ay, x, y, z] of beads) {
      g.add({ count: 2, f32: new Float32Array([ax, ay, z, 0, 1, 200, x, y, z, 1.4, 1, 200]), meta: new Uint32Array([0, 1]), tEnd: new Float64Array([t + 1, t + 2]) });
      t += 2;
    }
    return t;
  };
  const heights = (g: PrintGrowth) => g.layers.map((l) => +l.z.toFixed(2));

  test('the purge line is no layer of the part, also when it is two beads high', () => {
    const g = new PrintGrowth();
    // As a file for this printer begins: 0.25 and 0.45 mm at the front edge, then the part.
    lay(g, 0, [55, -110, -55, -110, 0.25], [-55, -110, 55, -110, 0.45], [-9, -9, 9, -9, 0.2], [9, -9, 9, 9, 0.2], [-9, -9, 9, -9, 0.4], [-9, -9, 9, -9, 0.6]);
    expect(heights(g)).toEqual([0.2, 0.4, 0.6]);
    // The plastic of the line stays.
    expect(g.records).toBe(6);
    // One bead at 0.25 mm.
    const one = new PrintGrowth();
    lay(one, 0, [-80, 90, 80, 90, 0.25], [-9, -9, 9, -9, 0.2], [-9, -9, 9, -9, 0.4]);
    expect(heights(one)).toEqual([0.2, 0.4]);
  });

  test('a layer that follows the bed mesh is one layer', () => {
    const g = new PrintGrowth();
    let t = 0;
    // Forge-X 1.4.2 with a new bed mesh: each layer rises and falls by 0.03 mm.
    for (const z of [0.2, 0.4, 0.6]) t = lay(g, t, [-9, -9, 9, -9, z - 0.01], [9, -9, 9, 9, z + 0.02], [9, 9, -9, 9, z - 0.01]);
    expect(heights(g)).toEqual([0.19, 0.39, 0.59]);
    expect(g.layers[2]!.tEnd).toBe(t);
    // Thin layers are still told apart.
    const thin = new PrintGrowth();
    lay(thin, 0, [-9, -9, 9, -9, 0.2], [-9, -9, 9, -9, 0.28], [-9, -9, 9, -9, 0.36]);
    expect(heights(thin)).toEqual([0.2, 0.28, 0.36]);
  });

  test('plastic below the layer inside the part begins no new count', () => {
    const g = new PrintGrowth();
    lay(g, 0, [-9, -9, 9, -9, 0.2], [9, -9, 9, 9, 0.2], [-9, -9, 9, -9, 0.4], [-9, 0, 9, 0, 0.3], [-9, 5, 9, 5, 0.2], [-9, -9, 9, -9, 0.6]);
    expect(heights(g)).toEqual([0.2, 0.4, 0.6]);
  });

  test('a turn of a spiral vase is one layer, though it rises all the time', () => {
    const g = new PrintGrowth();
    const [turns, parts, radius, high] = [12, 240, 15, 0.3];
    const [f32, tEnd]: [number[], number[]] = [[radius, 0, 0.2, 0, 1, 200], [100]];
    for (let i = 1; i <= turns * parts; i++) {
      const a = (i / parts) * 2 * Math.PI;
      // The first turn lies level on the plate and the last one on the spiral. One step of the motor is 0.0025 mm, so not every bead rises.
      const up = Math.min(turns - 2, Math.max(0, i / parts - 1));
      f32.push(radius * Math.cos(a), radius * Math.sin(a), 0.2 + Math.round((high * up) / 0.0025) * 0.0025, 0.026, 0.05, 200);
      tEnd.push(100 + i * 0.05);
    }
    g.add({ count: tEnd.length, f32: new Float32Array(f32), meta: Uint32Array.from(tEnd, (_, i) => Math.min(i, 1)), tEnd: new Float64Array(tEnd) });
    expect(g.layers).toHaveLength(turns);
    expect(g.layers.at(-1)!.tEnd).toBeCloseTo(tEnd.at(-1)!, 6);
  });

  test('the last plastic of a layer that comes while Z rises is no layer', () => {
    const g = new PrintGrowth();
    const t = lay(g, 0, [-9, -9, 9, -9, 0.2], [-9, -9, 9, -9, 0.5]);
    // Seen in a recorded print: 0.05 mm up within the last record.
    g.add({ count: 1, f32: new Float32Array([9.1, -9, 0.56, 0.01, 0.01, 200]), meta: new Uint32Array([1]), tEnd: new Float64Array([t + 0.01]) });
    lay(g, t + 1, [-9, -9, 9, -9, 0.8]);
    expect(heights(g)).toEqual([0.2, 0.5, 0.8]);
  });

  test('tells where the part lies and how long nothing was laid', () => {
    const { g, end } = squares(5);
    g.update(end, 30, camera, 500, [0, 0, 2]);
    const e = g.lies()!;
    expect([e.x0, e.x1, e.y0, e.y1, +e.top.toFixed(2)]).toEqual([-10, 10, -10, 10, 2]);
    expect(g.idle(end + 5)).toBeCloseTo(5, 6);
    // Loose, it is where the head has pushed it: the middle of its corners moves along.
    g.setLoose(true);
    g.update(end + 1, 30, camera, 500, [0, 0, 2]);
    g.update(end + 1, 30, camera, 500, [8, -4, 2]);
    const [s, p] = [shift(g).uShift.value, (shift(g) as unknown as { uPivot: { value: THREE.Vector2 } }).uPivot.value];
    expect(Math.hypot(s.x, s.y)).toBeGreaterThan(1);
    const l = g.lies()!;
    const to = [p.x + s.x + (0 - p.x) * s.z - (0 - p.y) * s.w, -(p.y + s.y + (0 - p.x) * s.w + (0 - p.y) * s.z)];
    expect((l.x0 + l.x1) / 2).toBeCloseTo(to[0]!, 4);
    expect((l.y0 + l.y1) / 2).toBeCloseTo(to[1]!, 4);
    g.clear();
    expect(g.lies()).toBeNull();
    expect(g.idle(end)).toBe(Infinity);
  });

  test('a print of one layer is a part, a purge line is none', () => {
    const g = new PrintGrowth();
    const t = lay(g, 0, [-60, -107, 60, -107, 0.3], [60, -106.4, -60, -106.4, 0.3]);
    expect(g.lies()).toBeNull();
    lay(g, t, [58, 58, 90, 58, 0.2], [90, 58, 90, 90, 0.2]);
    const { x0, x1, y0, y1 } = g.lies()!;
    expect([x0, x1, y0, y1].map(Math.round)).toEqual([-60, 90, -107, 90]);
  });

  test('the plate is clear after homing, also of a flat print', () => {
    const g = new PrintGrowth();
    const layer = (t: number, z: number) => lay(g, t, [-9, -9, 9, -9, z], [9, -9, 9, 9, z], [9, 9, -9, 9, z]);
    let t = layer(layer(0, 0.2), 0.4);
    // A pause in the first layers lifts the head and goes on.
    g.add({ count: 1, f32: new Float32Array([100, 100, 60, 0, 1, 200]), meta: new Uint32Array([0]), tEnd: new Float64Array([t + 300]) });
    t = layer(t + 300, 0.4);
    expect(g.records).toBe(9);
    // The switch of Z is at 220 mm.
    g.add({ count: 1, f32: new Float32Array([-37, 21, 219.9, 0, 1, 200]), meta: new Uint32Array([0]), tEnd: new Float64Array([t + 300]) });
    layer(t + 300, 0.2);
    // The first bead only tells where the new print begins.
    expect(g.records).toBe(2);
    expect(heights(g)).toEqual([0.2]);
  });

  test('a loose print is pushed only while the nozzle is over it', () => {
    const { g, end } = squares(5);
    g.update(end, 30, camera, 500, [0, 0, 2]);
    g.setLoose(true);
    const u = shift(g);
    expect(u.uLoose.value.z).toBeCloseTo(2, 4);
    g.update(end, 30, camera, 500, [100, 100, 2]);
    g.update(end, 30, camera, 500, [90, 100, 2]);
    expect(u.uShift.value.toArray()).toEqual([0, 0, 1, 0]);
    g.update(end, 30, camera, 500, [0, 0, 2]);
    const x = u.uShift.value.x;
    g.update(end, 30, camera, 500, [5, 0, 2]);
    expect(u.uShift.value.x - x).toBeCloseTo(1.5, 6);
    g.clear();
    expect(u.uLoose.value.x).toBe(1e9);
  });
});

describe('changed', () => {
  const rests = (g: PrintGrowth, from: number, s: number) => {
    let n = 0;
    for (let i = 0; i <= s * 10; i++) if (g.changed(from + i / 10)) n++;
    return n;
  };

  test('each picture differs while plastic is laid and cools, none after that', () => {
    const { g, end } = squares(3);
    expect(rests(g, end - 5, 5)).toBe(51);
    expect(rests(g, end, 17)).toBe(170);
    g.changed(end + 30);
    expect(rests(g, end + 30, 60)).toBe(0);
  });

  test('the plastic has stopped shining when it counts as at rest', () => {
    // beadTemp() with the fan off and the thickest bead, from 300 °C in a chamber of 70 °C.
    const tau = 5.5 * (0.4 + 2.2 * 0.31);
    expect(70 + 230 * Math.exp(-18 / tau)).toBeLessThan(95);
  });

  test('new plastic, an earlier time, another print and a print that comes loose show', () => {
    const { g, end } = squares(3);
    const late = end + 100;
    g.update(late, 30, camera, 800);
    g.changed(late);
    g.changed(late);
    expect(g.changed(late)).toBe(false);
    expect(g.changed(g.layers[0]!.tEnd)).toBe(true);
    expect(g.changed(g.layers[0]!.tEnd)).toBe(false);
    expect(g.changed(late)).toBe(true);
    expect(g.changed(late + 1)).toBe(false);
    g.setLoose(true);
    expect(g.changed(late + 2)).toBe(true);
    expect(g.changed(late + 3)).toBe(false);
    g.setLoose(false);
    expect(g.changed(late + 4)).toBe(true);
    const kept = squares(2, true).g.kept()!;
    g.restore(kept, late);
    expect(g.changed(late + 5)).toBe(true);
    g.clear();
    expect(g.changed(late + 6)).toBe(true);
    expect(g.changed(late + 7)).toBe(false);
  });

  test('a print that comes loose after a rest does so at the time of then', () => {
    const { g, end } = squares(3);
    g.update(end + 40, 30, camera, 800);
    g.changed(end + 40);
    g.changed(end + 400);
    g.setLoose(true);
    const { uLoose } = shift(g);
    expect(uLoose.value.x + (g as unknown as { base: number }).base).toBeCloseTo(end + 400, 6);
  });
});
