// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import * as THREE from 'three';
import { cameraHint, throughLens, topDown } from './chamber';
import { DIMS } from './dims';

test('the picture stands upright', () => {
  // Two pixels wide, three high; each row is filled with its number from the bottom.
  const px = Uint8Array.from({ length: 24 }, (_, i) => Math.floor(i / 8));
  expect([...topDown(px, 2, 3)]).toEqual([2, 1, 0].flatMap((v) => Array<number>(8).fill(v)));
});

test('the lens has the angle that FlashForge names, across the picture', () => {
  const c = new THREE.PerspectiveCamera();
  throughLens(c);
  const edge = new THREE.Vector3(1, 0, 0.5).unproject(c).sub(c.position).normalize();
  const middle = c.getWorldDirection(new THREE.Vector3());
  expect(2 * THREE.MathUtils.radToDeg(edge.angleTo(middle))).toBeCloseTo(DIMS.chamberCamera.across, 3);
  // Down, to the rear and to the left, from the front right pillar.
  expect([middle.x < 0, middle.y < 0, middle.z < 0]).toEqual([true, true, true]);
});

test('the line below the view says only what the page knows', () => {
  expect(cameraHint(false)).toBe('Chamber camera, 640\u00a0×\u00a0480. This view does not turn.');
  expect(cameraHint(true)).toEndWith(" The printer's software reads it now.");
});
