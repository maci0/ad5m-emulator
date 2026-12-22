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
