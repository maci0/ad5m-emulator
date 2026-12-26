import { expect, test } from 'bun:test';
import * as THREE from 'three';
import { Ad5mFault } from '../twin/layout.gen';
import { FAN_RPM } from './dims';
import { blades, blurOf, FANS, fanDuty, Fans, turnOf } from './fans';
import { loadPacked, pageMatrix } from './model/packed';
import { type FanName, INERTIA, spin } from './rotor';

const NAMES = Object.keys(FANS) as FanName[];
const gap = (n: FanName) => (2 * Math.PI) / FANS[n].blades;
/** Blades in the picture turn by less than half a gap, or the eye joins the wrong ones. */
test('a running fan turns forwards at any frame rate and duty', () => {
  for (const n of NAMES)
    for (const fps of [1.5, 5, 30, 60, 120, 144])
      for (const duty of [0.05, 0.2, 0.4, 0.7, 1]) {
        const step = turnOf(FAN_RPM[n] * duty, FANS[n].blades, 1 / fps) / gap(n);
        expect(step).toBeGreaterThan(0.03);
        expect(step).toBeLessThan(0.3);
      }
});

test('blades give way to the disc before their true speed would alias', () => {
  for (const n of NAMES) expect(blurOf(FAN_RPM[n] * 0.1)).toBeGreaterThan(0.9);
  expect(blurOf(0)).toBe(0);
});

const parts = () => new Map(NAMES.map((n) => {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.BoxGeometry(80, 80, 80)));
  return [FANS[n].part, g];
}));

test('the duty reaches each rotor, and the fans stand with the clock', () => {
  const p = parts();
  const fans = new Fans((n) => p.get(n)!);
  const turned = (n: FanName) => p.get(FANS[n].part)!.rotation[FANS[n].axis];
  const state = { fan: { part: 1, heatbreak: 1, chamber: 1, internal: 0, external: 1, pcb: 1 }, faults: 0 };
  for (let i = 0; i < 10; i++) fans.update(fanDuty(state, true), 1 / 60, false);
  for (const n of NAMES) expect(turned(n) * FANS[n].turn > 0).toBe(n !== 'internal');
  const before = NAMES.map(turned);
  fans.update(fanDuty(state, true), 0, false);
  expect(NAMES.map(turned)).toEqual(before);
  for (let i = 0; i < 3000; i++) fans.update(fanDuty({ ...state, fan: { part: 0, heatbreak: 0, chamber: 0, internal: 0, external: 0, pcb: 0 } }, false), 1 / 60, false);
  const still = NAMES.map(turned);
  fans.update(fanDuty({ ...state, fan: { part: 0, heatbreak: 0, chamber: 0, internal: 0, external: 0, pcb: 0 } }, false), 1 / 60, false);
  expect(NAMES.map(turned)).toEqual(still);
});

test('rotors come up to speed and run down as measured, at any frame rate', () => {
  const after = (speed: number, duty: number, s: number, fps: number) => {
    for (let i = 0; i < s * fps; i++) speed = spin(speed, duty, INERTIA.part, 1 / fps);
    return speed;
  };
  for (const fps of [50, 144]) {
    // 94 % after a second, measured on the part fan.
    expect(after(0, 1, 1, fps)).toBeCloseTo(0.94, 1);
    // Switched off, it still turns after the 0.2 s in which its duty is gone, and stands in the end.
    expect(after(1, 0, 0.2, fps)).toBeGreaterThan(0.8);
    expect(after(1, 0, 2, fps)).toBeGreaterThan(0.1);
    expect(after(1, 0, 20, fps)).toBe(0);
  }
});

test('a heat sink fan that a fault holds does not turn', () => {
  const fan = { part: 0, heatbreak: 1, chamber: 0, internal: 0, external: 0, pcb: 0 };
  expect(fanDuty({ fan, faults: 0 }, true).heatbreak).toBe(1);
  expect(fanDuty({ fan, faults: Ad5mFault.AD5M_FAULT_FAN_HEATBREAK_DEAD }, true).heatbreak).toBe(0);
});

test('hub, blades, ring and direction of each fan fit the model', async () => {
  const { root, part: find } = await loadPacked();
  root.updateMatrixWorld(true);
  for (const n of NAMES) {
    const { part, axis, turn, hub, ring, blades: count } = FANS[n];
    const node = find(part);
    const inv = pageMatrix(node).multiply(node.matrixWorld.clone().invert());
    const angles: number[] = [];
    let far = 0;
    let inside = 0;
    const air = new THREE.Vector3();
    let outwards = 0;
    node.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      // The packed corners are whole numbers, which would clip.
      const src = (o.geometry as THREE.BufferGeometry).getAttribute('position');
      const at = Array.from({ length: src.count }, (_, i) => new THREE.Vector3().fromBufferAttribute(src, i));
      const g = new THREE.BufferGeometry().setFromPoints(at).applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld)).setIndex((o.geometry as THREE.BufferGeometry).index);
      const [middle, outer] = blades(g, axis, hub * 1.01);
      inside += middle.index!.count;
      const p = outer.getAttribute('position');
      const ahead = new THREE.Vector3(Number(axis === 'x'), 0, Number(axis === 'z'));
      for (let i = 0; i < outer.index!.count; i += 3) {
        const [a, b, c] = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(p, outer.index!.getX(i + k))) as [THREE.Vector3, THREE.Vector3, THREE.Vector3];
        const face = b.clone().sub(a).cross(c.clone().sub(a));
        const size = face.length();
        if (size < 1e-9) continue;
        const r = a.add(b).add(c);
        r.addScaledVector(ahead, -r.dot(ahead)).normalize();
        // A face pushes the air along its normal, as far as it moves that way.
        const pushes = face.dot(ahead.clone().cross(r).multiplyScalar(turn)) / size;
        air.addScaledVector(face, pushes);
        outwards += pushes * face.dot(r);
      }
      for (const i of outer.index!.array) {
        const a = axis === 'x' ? p.getZ(i) : p.getX(i);
        const r = Math.hypot(a, p.getY(i));
        far = Math.max(far, r);
        if (r > ring[1] * 0.96) angles.push(Math.atan2(p.getY(i), a));
      }
    });
    expect(inside).toBeGreaterThan(0);
    // The heat sink is to the right of its fan, the rear panel behind the others.
    if (n === 'heatbreak') expect(air.x).toBeGreaterThan(100);
    else if (n === 'external' || n === 'internal' || n === 'supply') expect(air.z).toBeLessThan(-100);
    // Blades of a drum lean forwards: their front looks inwards.
    else expect(outwards).toBeLessThan(-100);
    expect(Math.abs(far - ring[1])).toBeLessThan(ring[1] * 0.06);
    // Turned by one gap, the tips fall on tips again.
    const has = (a: number) => angles.some((b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b))) < 0.02);
    expect(angles.filter((a) => !has(a + (2 * Math.PI) / count)).length).toBe(0);
    expect(angles.some((a) => !has(a + Math.PI / count))).toBe(true);
  }
});

test('rear fans sit centred behind their rear-panel grilles', async () => {
  const { root, part: find } = await loadPacked();
  root.updateMatrixWorld(true);
  // Three.js axes: X = Blender X, Y = Blender Z. Rear grilles in build_printer.py: (-73, 226) and (125, 63).
  const expected: readonly [FanName, number, number][] = [
    ['supply', -73, 226],
    ['external', 125, 63],
  ];
  for (const [name, gx, gz] of expected) {
    const pos = new THREE.Vector3();
    find(FANS[name].part).getWorldPosition(pos);
    expect(Math.abs(pos.x - gx)).toBeLessThan(0.5);
    expect(Math.abs(pos.y - gz)).toBeLessThan(0.5);
  }
});

test('at rest a fan comes up to speed without being turned, and tells when its picture changes', () => {
  const map = parts();
  const fans = new Fans((n) => map.get(n)!);
  const off = { part: 0, chamber: 0, heatbreak: 0, internal: 0, external: 0, supply: 0 };
  fans.update(off, 0.1, false);
  expect(fans.turning).toEqual([]);
  const seen = new Set([fans.looks.join()]);
  for (let i = 0; i < 200; i++) {
    fans.rest({ ...off, supply: 1 }, 0.02);
    seen.add(fans.looks.join());
  }
  expect(fans.turning).toEqual(['supply']);
  expect(map.get(FANS.supply.part)!.rotation.z).toBeCloseTo(0, 9);
  // Standing, turning blades, blades with the disc, the disc.
  expect(seen.size).toBeGreaterThanOrEqual(3);
  expect(fans.looks.at(-1)).toBe(3);
  for (let i = 0; i < 1000; i++) fans.rest(off, 0.02);
  expect(fans.turning).toEqual([]);
  expect(fans.looks).toEqual([0, 0, 0, 0, 0, 0]);
});
