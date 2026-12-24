// Image-based light, generated from emissive panels. No captured HDRIs.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';

export type RoomLight = 'studio' | 'dark';
/** What stands around the printer: a room with a table, or paper without end. */
export type Place = 'room' | 'paper';

function panel(w: number, h: number, rgb: [number, number, number], k: number, p: THREE.Vector3Tuple): THREE.Mesh {
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(w, h),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(...rgb).multiplyScalar(k), side: THREE.DoubleSide }),
  );
  m.position.set(...p);
  m.lookAt(0, 0.5, 0);
  return m;
}

function gradientRoom(top: THREE.Color, mid: THREE.Color, low: THREE.Color): THREE.Mesh {
  return new THREE.Mesh(
    new THREE.SphereGeometry(20, 48, 32),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: { a: { value: top }, b: { value: mid }, c: { value: low } },
      vertexShader: 'varying vec3 d; void main(){ d=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }',
      fragmentShader:
        'uniform vec3 a,b,c; varying vec3 d; void main(){ float y=normalize(d).y; vec3 col=y>0.?mix(b,a,smoothstep(0.,.9,y)):mix(b,c,smoothstep(0.,.35,-y)); gl_FragColor=vec4(col,1.); }',
    }),
  );
}

/** Large soft boxes over a pale room, or one cool window in a dark one. */
export function makeEnvironment(renderer: THREE.WebGLRenderer, kind: RoomLight): THREE.Texture {
  const s = new THREE.Scene();
  const c = (r: number, g: number, b: number) => new THREE.Color(r, g, b);
  if (kind === 'studio') {
    s.add(gradientRoom(c(0.5, 0.52, 0.54), c(0.34, 0.35, 0.36), c(0.4, 0.41, 0.41)));
    s.add(panel(5, 3.2, [1, 0.985, 0.96], 7.5, [-1.5, 7, 3.5]));
    s.add(panel(1.1, 6.5, [0.95, 0.98, 1], 8.5, [-8, 3, 3]));
    s.add(panel(0.7, 6, [1, 0.97, 0.93], 6, [8, 3.2, 1.5]));
    // Behind the machine, for the rear panel.
    s.add(panel(6, 4, [1, 0.99, 0.97], 10.5, [-1, 4.7, -7]));
    s.add(panel(2.2, 2.4, [1, 1, 1], 1.6, [5, 2.5, 8]));
    // Flags keep dark edges in the reflections so the black shell reads.
    s.add(panel(3, 6, [0.03, 0.03, 0.035], 1, [-4.5, 2.5, 8]));
    s.add(panel(4, 2.5, [0.04, 0.04, 0.045], 1, [7.5, 1.2, -4]));
  } else {
    s.add(gradientRoom(c(0.006, 0.008, 0.012), c(0.008, 0.01, 0.014), c(0.003, 0.003, 0.004)));
    s.add(panel(1, 5, [0.55, 0.72, 1], 0.85, [-8, 3, -1]));
    s.add(panel(3, 0.5, [0.6, 0.75, 1], 0.5, [3, 6, -6]));
    s.add(panel(0.5, 3, [1, 0.8, 0.6], 0.22, [8, 2, 4]));
  }
  const gen = new THREE.PMREMGenerator(renderer);
  const rt = gen.fromScene(s, 0.02, 0.1, 50, { position: new THREE.Vector3(0, 0.6, 0) });
  gen.dispose();
  s.traverse((o) => {
    if (o instanceof THREE.Mesh) {
      o.geometry.dispose();
      (o.material as THREE.Material).dispose();
    }
  });
  return rt.texture;
}
