// Finds where the line of each label in the exploded view ends: the visible
// point of the part that is nearest to the place wished for in explode.ts. Also
// writes the points that make the outline of the machine. Run it after a change
// of the model or of explode.ts: bun src/scene/model/pins.ts (from web/)
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { APART } from '../explode';
import { explodedCamera, HEIGHTS, loadPacked, outline, pageMatrix, PICTURES, pose } from './packed';

const STEPS = 28;
const model = await loadPacked();
const outlines = { closed: outline(model, false), apart: outline(model, true) };
/** The picture in which the room around a point is measured. */
const MAIN = PICTURES[5];
const pins: Record<string, number[]> = {};
const ray = new THREE.Raycaster();

/** Bounds of a part in its own axes. */
function bounds(part: THREE.Object3D): THREE.Box3 {
  const inv = part.matrixWorld.clone().invert();
  const box = new THREE.Box3();
  part.traverse((o) => {
    if (o instanceof THREE.Mesh) box.union((o.geometry as THREE.BufferGeometry).boundingBox!.clone().applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld)));
  });
  return box;
}

for (const [name, a] of Object.entries(APART)) {
  if (!a.label) continue;
  const part = model.part(name);
  pose(model, [0, 0, HEIGHTS[1]], 1);
  const camera = explodedCamera(outlines.apart, MAIN);
  const box = bounds(part);
  const [fx, fy, fz] = a.at ?? [0.5, 0.5, 0.5];
  // explode.ts counts Y to the rear and Z up, three.js Z to the front.
  const wish = part.localToWorld(new THREE.Vector3(fx, fz, 1 - fy).multiply(box.getSize(new THREE.Vector3())).add(box.min));
  const world = new THREE.Box3().setFromObject(part);
  const middle = world.getCenter(new THREE.Vector3());
  const far = world.getSize(new THREE.Vector3()).length() / 2;
  const sight = middle.clone().sub(camera).normalize();
  const right = new THREE.Vector3().crossVectors(sight, new THREE.Vector3(0, 1, 0)).normalize();
  const up = new THREE.Vector3().crossVectors(right, sight);
  const found: { at: THREE.Vector3; off: number }[] = [];
  for (let i = 0; i <= STEPS; i++) {
    for (let j = 0; j <= STEPS; j++) {
      const to = middle.clone().addScaledVector(right, ((2 * i) / STEPS - 1) * far).addScaledVector(up, ((2 * j) / STEPS - 1) * far);
      ray.set(camera, to.sub(camera).normalize());
      const hit = ray.intersectObject(part, true)[0];
      if (!hit) continue;
      const d = hit.point.clone().sub(wish);
      found.push({ at: part.worldToLocal(hit.point.clone()), off: Math.hypot(d.dot(right), d.dot(up)) });
    }
  }
  found.sort((p, q) => p.off - q.off);
  /** Whether the point, and a little around it, is seen in every picture. */
  const clear = (at: THREE.Vector3, room: number): boolean => HEIGHTS.every((z) => {
    pose(model, [0, 0, z], 1);
    const p = part.localToWorld(at.clone());
    return PICTURES.every((picture) => {
      const from = explodedCamera(outlines.apart, picture);
      const hit = model.meets(from, p, name);
      if (hit?.part !== name || hit.at.distanceTo(p) > 1) return false;
      return picture !== MAIN || [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([x, y]) => model.meets(from, p.clone().addScaledVector(right, x! * room).addScaledVector(up, y! * room), name)?.part === name);
    });
  });
  const pin = [5, 2.5, 1].map((room) => found.slice(0, 160).find((f) => clear(f.at, room))).find(Boolean);
  if (!pin) {
    console.error(`${name}: no point is seen in every picture (${found.length} tried)`);
    process.exitCode = 1;
    continue;
  }
  pins[name] = pin.at.clone().applyMatrix4(pageMatrix(part)).toArray().map((v) => Number(v.toFixed(1)));
  console.log(name.padEnd(16), String(pins[name]).padEnd(24), `${pin.off.toFixed(0)} mm from the wish`);
}
await Bun.write(`${import.meta.dir}/pins.json`, `${JSON.stringify(pins).replaceAll('],', '],\n ').replace('{', '{\n ').replace('}', '\n}')}\n`);
const points = (list: THREE.Vector3[]) => [...new Set(list.map((p) => JSON.stringify(p.toArray().map(Math.round))))].map((p) => `    ${p}`).join(',\n');
await Bun.write(`${import.meta.dir}/outline.json`, `{\n  "closed": [\n${points(outlines.closed)}\n  ],\n  "apart": [\n${points(outlines.apart)}\n  ]\n}\n`);
