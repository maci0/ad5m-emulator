// What the views really show, against the packed model.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeAll, expect, test } from 'bun:test';
import * as THREE from 'three';
import { KY, NOZZLE_Y } from './dims';
import { APART } from './explode';
import { PICTURE, throughLens } from './chamber';
import { distanceFor, type Extent, frameOf, frameOfPart, throughDoor } from './framing';
import { cameraOf, explodedCamera, FOV, HEIGHTS, loadPacked, outline, type Packed, pageMatrix, PICTURES, pose } from './model/packed';
import PINS from './model/pins.json';
import { SHOTS } from './rig';

/** Shapes of the picture: phones with and without instruments, tablets, docks from narrow to wide, large screens. */
const ASPECTS = [0.45, 0.55, 0.65, 0.75, 0.9, 1.05, 1.24, 1.45, 1.75, 2.1, 2.6] as const;
const PRINT = SHOTS.find((s) => s.id === 'print')!;
/** The first layer, a part half way, the last layer of a high one. */
const TOPS = [0.2, 25, 60, 180] as const;
/** Middle, the four corners of the plate and the place of the first line. */
const PLACES = [[0, 0], [-100, -100], [100, -100], [-100, 100], [100, 100], [-105, 20]] as const;

let model: Packed;
beforeAll(async () => {
  model = await loadPacked();
});

test('nothing stands between the camera of the view "Print" and the nozzle or the layer', () => {
  const hidden: string[] = [];
  for (const [x, y] of PLACES) {
    for (const top of TOPS) {
      pose(model, [x, y, top], 0);
      const part: Extent = { x0: x - 12, x1: x + 12, y0: y - 12, y1: y + 12, top };
      for (const aspect of ASPECTS) {
        const f = frameOf(part, [x, y, top], aspect, PRINT.az);
        const s = throughDoor(f, PRINT.az, PRINT.el, FOV, aspect);
        const camera = cameraOf(s.target, s.az, s.el, distanceFor(f.w, f.h, FOV, aspect));
        // The tip, and the front edge of the layer it lays.
        for (const [what, to] of [['nozzle', new THREE.Vector3(x, NOZZLE_Y + 0.4, -KY - y)], ['layer', new THREE.Vector3(x, NOZZLE_Y - 0.1, -KY - y + 12)]] as const) {
          const hit = model.meets(camera, to);
          const left = hit ? hit.at.distanceTo(to) : 0;
          const short = hit !== null && camera.distanceTo(hit.at) < camera.distanceTo(to) - 3;
          if (short) hidden.push(`${what} at ${x},${y}, layer ${top}, shape ${aspect}: ${hit.part} stands ${left.toFixed(0)} mm before it`);
        }
      }
    }
  }
  expect(hidden).toEqual([]);
}, 20_000);

test('nothing stands between the camera of the view "Print" and a part that the head has left', () => {
  const hidden: string[] = [];
  // Where the bed and the head go after the end: down to 100 mm, or the head only drives away.
  for (const [top, nozzle] of [[10, [110, 20, 10]], [19, [50, 50, 100]], [0.8, [-110, 110, 100]], [150, [50, 50, 200]]] as const) {
    pose(model, [...nozzle], 0);
    for (const [x, y] of [[0, 0], [-80, 80], [80, -80]] as const) {
      const f = frameOfPart({ x0: x - 12, x1: x + 12, y0: y - 12, y1: y + 12, top }, nozzle[2]);
      for (const aspect of ASPECTS) {
        const s = throughDoor(f, PRINT.az, PRINT.el, FOV, aspect);
        const camera = cameraOf(s.target, s.az, s.el, distanceFor(f.w, f.h, FOV, aspect));
        for (const up of [0.5, top]) {
          const to = new THREE.Vector3(x, NOZZLE_Y - nozzle[2] + up, -KY - y + 12);
          const hit = model.meets(camera, to);
          if (hit && camera.distanceTo(hit.at) < camera.distanceTo(to) - 3) hidden.push(`part at ${x},${y}, ${top} high, nozzle ${nozzle.join()}, shape ${aspect}: ${hit.part} before it`);
        }
      }
    }
  }
  expect(hidden).toEqual([]);
});

test('the camera in the chamber sees the bed at every height, past its own housing', () => {
  const c = new THREE.PerspectiveCamera();
  throughLens(c);
  const wrong: string[] = [];
  for (const z of [0.2, 60, 180]) {
    pose(model, [-100, 100, z], 0);
    for (const [x, y] of [[0, 0], [-60, 60], [60, 60], [-60, -60]] as const) {
      const to = new THREE.Vector3(x, NOZZLE_Y - z, -KY - y);
      // The picture begins at the near plane, in front of the ring around the lens.
      const from = c.position.clone().lerp(to, c.near / c.position.distanceTo(to));
      const hit = model.meets(from, to);
      if (hit && c.position.distanceTo(hit.at) < c.position.distanceTo(to) - 3) wrong.push(`${hit.part} before ${x},${y} at Z ${z}`);
      const p = to.clone().project(c);
      if (z < 100 && (Math.abs(p.x) > 1 || Math.abs(p.y) > 1)) wrong.push(`${x},${y} at Z ${z} is outside of the picture`);
    }
  }
  expect(wrong).toEqual([]);
  expect(c.aspect).toBe(PICTURE.width / PICTURE.height);
});

test('every line of the exploded view ends on a visible surface of its own part', () => {
  const pins = PINS as Record<string, number[]>;
  const wrong: string[] = [];
  for (const [name, a] of Object.entries(APART)) if (a.label && !pins[name]) wrong.push(`${name} has no pin`);
  const points = outline(model, true);
  for (const z of HEIGHTS) {
    pose(model, [0, 0, z], 1);
    for (const [name, pin] of Object.entries(pins)) {
      const part = model.part(name);
      const at = part.localToWorld(new THREE.Vector3().fromArray(pin).applyMatrix4(pageMatrix(part).invert()));
      for (const picture of PICTURES) {
        const hit = model.meets(explodedCamera(points, picture), at, name);
        if (hit?.part !== name || hit.at.distanceTo(at) > 1.5) wrong.push(`${name}, bed at ${z}, picture ${picture.join('x')}: the line ends on ${hit?.part ?? 'nothing'}`);
      }
    }
  }
  expect(wrong).toEqual([]);
});
