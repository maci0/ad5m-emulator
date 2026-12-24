// A USB stick in the port beside the display. Its looks are made up: an
// ordinary stick with a plain body.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { DIMS } from './dims';
import { makeSurface, type SurfaceTextures } from './materials';

/** In the axes of the header. The place is that of the connector in model/build_printer.py. */
export function usbStick(tex: SurfaceTextures): THREE.Group {
  const { stripZ, tilt } = DIMS.shell;
  const group = new THREE.Group();
  const part = (w: number, h: number, d: number, r: number, z: number, surface: string) => {
    const m = new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 3, r), makeSurface(surface, tex, null, { inside: false }));
    m.geometry.setAttribute('aoUv', m.geometry.getAttribute('uv'));
    m.position.set(0, 0, z);
    m.castShadow = m.receiveShadow = true;
    group.add(m);
  };
  // The plug is 12 x 4.5 mm (USB 2.0, type A); 3 mm of it stay in sight.
  part(12, 4.5, 14, 0.4, -4, 'alu');
  part(17, 8, 40, 2.4, 23, 'blue');
  group.position.set(149, (383 - stripZ) / Math.cos(tilt), 2.4);
  // A click on it is one on the port.
  group.name = 'usb';
  group.visible = false;
  return group;
}
