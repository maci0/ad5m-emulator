// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { Vector3 } from 'three';
import { HIGHEST, keepInside, LOWEST, REACH } from './bounds';
import { WALL } from './room';
import { TABLE } from './table';

const near = (a: Vector3, b: Vector3): boolean => a.distanceTo(b) < 1e-6;

test('wherever it is sent, the camera stays over the table and in front of the walls', () => {
  let n = 0;
  for (const far of [90, 700, 3000, 20000]) for (let az = 0; az < 360; az += 30) for (const el of [-89, -40, -5, 0, 20, 60, 89]) {
    for (const at of [[0, 212, 0], [900, 0, 700], [-4000, 5000, 3000], [0, -3000, 0]] as const) {
      const target = new Vector3(...at);
      const [a, e] = [(az * Math.PI) / 180, (el * Math.PI) / 180];
      const camera = new Vector3(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)).multiplyScalar(far).add(target);
      keepInside(camera, target);
      expect(camera.y).toBeGreaterThanOrEqual(LOWEST - 1e-6);
      expect(camera.y).toBeLessThanOrEqual(Math.max(HIGHEST, REACH) + 1e-6);
      expect(Math.hypot(camera.x, camera.z)).toBeLessThanOrEqual(REACH + 1e-6);
      expect(target.y).toBeGreaterThanOrEqual(0);
      const [c, t] = [camera.clone(), target.clone()];
      keepInside(camera, target);
      // Held once, it stands still: no trembling at the limit.
      expect(camera.distanceTo(c) + target.distanceTo(t)).toBeLessThan(1e-3);
      n++;
    }
  }
  expect(n).toBe(4 * 12 * 7 * 4);
});

test('a view inside the limits is left alone', () => {
  const [camera, target] = [new Vector3(-600, 450, 1400), new Vector3(0, 212, 0)];
  const [c, t] = [camera.clone(), target.clone()];
  keepInside(camera, target);
  expect(near(camera, c) && near(target, t)).toBe(true);
});

test('a view of the page that looks below the table, to leave room for controls, does not jump when it is touched', () => {
  const chosen = new Vector3(-11.5, -134.1, 52.6);
  const [camera, target] = [new Vector3(-1160, 313.5, 2634), chosen.clone()];
  const c = camera.clone();
  keepInside(camera, target, 3000, chosen);
  expect(near(camera, c) && near(target, chosen)).toBe(true);
});

test('at the lower limit the view turns up and keeps its distance', () => {
  const [camera, target] = [new Vector3(0, -300, 900), new Vector3(0, 212, 0)];
  const far = camera.distanceTo(target);
  keepInside(camera, target);
  expect(camera.y).toBeCloseTo(LOWEST, 6);
  expect(camera.distanceTo(target)).toBeCloseTo(far, 6);
});

test('a view of the page from farther away may stay there', () => {
  const [camera, target] = [new Vector3(0, 500, 5200), new Vector3(0, 212, 0)];
  keepInside(camera, target, 5400);
  expect(camera.z).toBeCloseTo(5200, 6);
});

test('the limits lie inside the room and outside the table', () => {
  expect(REACH).toBeLessThan(WALL - 500);
  expect(REACH).toBeGreaterThan(Math.hypot(TABLE.width / 2, TABLE.depth / 2) + 1000);
});
