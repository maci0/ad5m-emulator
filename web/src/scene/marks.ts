// Marks parts of the printer: clearly where they are in view, faintly through
// whatever stands before them.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { PANE_FILTER } from './materials';

const VERT = /* glsl */ `
varying vec3 vN, vV;
void main(){
	vec4 p = modelViewMatrix * vec4( position, 1.0 );
	vN = normalize( normalMatrix * normal ); vV = normalize( - p.xyz );
	gl_Position = projectionMatrix * p;
}`;
const FRAG = /* glsl */ `
uniform vec3 uColor; uniform float uBase, uRim; varying vec3 vN, vV;
void main(){
	float rim = pow( 1.0 - abs( dot( normalize( vN ), normalize( vV ) ) ), 1.6 );
	gl_FragColor = vec4( uColor, clamp( uBase + uRim * rim, 0.0, 1.0 ) );
}`;

export class PartMarks {
  private readonly front: THREE.ShaderMaterial;
  private readonly through: THREE.ShaderMaterial;
  private shown: THREE.Mesh[] = [];

  constructor(private readonly part: (name: string) => THREE.Object3D) {
    const make = (base: number, rim: number, depthTest: boolean) =>
      new THREE.ShaderMaterial({
        vertexShader: VERT,
        fragmentShader: FRAG,
        uniforms: { uColor: { value: new THREE.Color(0.05, 0.75, 1.1) }, uBase: { value: base }, uRim: { value: rim } },
        transparent: true,
        depthTest,
        depthWrite: false,
        side: depthTest ? THREE.DoubleSide : THREE.FrontSide,
        polygonOffset: depthTest,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
    this.front = make(0.42, 0.5, true);
    this.through = make(0.13, 0.45, false);
  }

  set(parts: readonly string[]): void {
    for (const m of this.shown) m.removeFromParent();
    this.shown = [];
    for (const name of parts) {
      const meshes: THREE.Mesh[] = [];
      this.part(name).traverse((o) => {
        if (o instanceof THREE.Mesh && o.name !== 'decal' && o.name !== 'mark' && o.name !== PANE_FILTER) meshes.push(o);
      });
      for (const m of meshes) {
        for (const [mat, order] of [[this.through, 900], [this.front, 901]] as const) {
          const copy = new THREE.Mesh(m.geometry as THREE.BufferGeometry, mat);
          copy.name = 'mark';
          copy.renderOrder = order;
          copy.raycast = () => {};
          m.add(copy);
          this.shown.push(copy);
        }
      }
    }
  }

  /** Off where another picture needs the colour target, as the thermal view does. */
  show(on: boolean): void {
    for (const m of this.shown) m.visible = on;
  }
}
