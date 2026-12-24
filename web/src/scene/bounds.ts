// Where the free camera may go in the room: over the table, and in front of the
// walls that the photograph shows.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Vector3 } from 'three';

/** Least height over the table top, mm, also beside the table: its underside is not made to be seen. */
export const LOWEST = 40;
/** Below the ceiling of the photograph, which is about 3 m over the floor. */
export const HIGHEST = 2000;
/** Farthest from the middle of the table, mm. The nearest wall is drawn at 3600. */
export const REACH = 2700;
/** Box in which the point looked at stays: the printer, also taken apart. */
const AIM = { x: 950, z: 800, low: 0, high: 1350 } as const;
const MIDDLE = new Vector3();

const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v));

/**
 * Bring camera and target back into the room. The direction of view changes
 * only where the camera would sink too low. `reach` is larger while a view that
 * the page chose stands farther away: a narrow window needs that, and the room
 * is drawn larger for it (room.ts). `chosen` is where that view looks: beside
 * the box when controls lie over the picture. It stays allowed, or the view would
 * jump under the finger that touches it.
 */
export function keepInside(camera: Vector3, target: Vector3, reach: number = REACH, chosen: Vector3 = MIDDLE): void {
  const dx = clamp(target.x, Math.min(-AIM.x, chosen.x), Math.max(AIM.x, chosen.x)) - target.x;
  const dy = clamp(target.y, Math.min(AIM.low, chosen.y), Math.max(AIM.high, chosen.y)) - target.y;
  const dz = clamp(target.z, Math.min(-AIM.z, chosen.z), Math.max(AIM.z, chosen.z)) - target.z;
  target.x += dx; target.y += dy; target.z += dz;
  camera.x += dx; camera.y += dy; camera.z += dz;
  let [x, y, z] = [camera.x - target.x, camera.y - target.y, camera.z - target.z];
  if (target.y + y < LOWEST) {
    // Turned up about the target, at the same distance.
    const far = Math.hypot(x, y, z);
    const flat = Math.hypot(x, z) || 1;
    y = LOWEST - target.y;
    const k = Math.sqrt(Math.max(0, far * far - y * y)) / flat;
    [x, z] = [x * k, z * k];
  }
  // How much of the way from the target stays inside the round wall and under the ceiling.
  const a = x * x + z * z;
  const b = target.x * x + target.z * z;
  const c = target.x * target.x + target.z * target.z - reach * reach;
  const wall = a + 2 * b + c > 0 ? (Math.sqrt(b * b - a * c) - b) / a : 1;
  const top = Math.max(HIGHEST, reach);
  const share = Math.min(wall, target.y + y > top ? (top - target.y) / y : 1);
  camera.set(target.x + x * share, Math.max(LOWEST, target.y + y * share), target.z + z * share);
}
