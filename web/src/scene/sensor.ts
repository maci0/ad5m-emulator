// A temperature sensor that came off its part and hangs from its two wires.
// Its size and where it hangs are guesses; no source shows a loose one.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { makeSurface, type SurfaceTextures } from './materials';
import { LiveTube } from './motion';

/** `line` in Blender axes from where the wires leave the part to the tip. */
export function looseSensor(line: readonly (readonly [number, number, number])[], tex: SurfaceTextures): THREE.Group {
  const group = new THREE.Group();
  const wire = makeSurface('white', tex, null);
  for (const side of [-0.55, 0.55]) {
    const tube = new LiveTube(24, 6, 0.45, wire);
    tube.follow(Float64Array.from(line.flatMap(([x, y, z]) => [x + side, y, z])));
    group.add(tube.mesh);
  }
  const [x, y, z] = line.at(-1)!;
  const tip = new THREE.Mesh(new THREE.CapsuleGeometry(1.5, 6, 6, 16), makeSurface('alu', tex, null));
  tip.geometry.setAttribute('aoUv', tip.geometry.getAttribute('uv'));
  tip.position.set(x, z - 3, -y);
  tip.castShadow = tip.receiveShadow = true;
  group.add(tip);
  group.visible = false;
  return group;
}
