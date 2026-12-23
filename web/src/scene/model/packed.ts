// The packed model without a browser, for tests and for pins.ts: what a line of
// sight meets first.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { DIMS, KY, NOZZLE_Y } from '../dims';
import { APART, apartBy, LIFT, travel } from '../explode';
import { fitOutline, nameRoom, outermost } from '../framing';
import { SHOTS } from '../rig';

/** See-through materials: a line of sight goes on behind them. */
const CLEAR: ReadonlySet<string> = new Set(['glass', 'lidglass']);
export const FOV = 26;

export interface Packed {
  root: THREE.Object3D;
  part(name: string): THREE.Object3D;
  /** The part and the point that the ray meets first, or null. Glass counts only when it belongs to `own`. */
  meets(from: THREE.Vector3, to: THREE.Vector3, own?: string): { part: string; at: THREE.Vector3 } | null;
}

export async function loadPacked(): Promise<Packed> {
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const file = await Bun.file(`${import.meta.dir}/printer.glb`).arrayBuffer();
  const gltf = await loader.parseAsync(file, '');
  const root = gltf.scene;
  const parts = new Map<string, THREE.Object3D>();
  root.traverse((o) => {
    if (o.userData['n'] !== 1) return;
    parts.set(o.name, o);
    o.userData['rest'] = o.position.clone();
    o.userData['turn'] = o.quaternion.clone();
  });
  const part = (name: string) => {
    const o = parts.get(name);
    if (!o) throw new Error(`printer.glb has no part "${name}"`);
    return o;
  };
  // Drawn once per link by the page, never where the model has it.
  part('chain_link').visible = false;
  root.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    const g = o.geometry as THREE.BufferGeometry;
    g.computeBoundingBox();
    g.computeBoundingSphere();
  });
  const seen = (o: THREE.Object3D | null): boolean => o === null || (o.visible && seen(o.parent));
  const named = (o: THREE.Object3D | null): string => (o === null ? '' : o.userData['n'] === 1 && o.name in APART ? o.name : named(o.parent));
  return {
    root,
    part,
    meets(from, to, own) {
      const ray = new THREE.Raycaster(from, to.clone().sub(from).normalize(), 0, 20000);
      for (const hit of ray.intersectObject(root, true)) {
        const m = (hit.object as THREE.Mesh).material as THREE.Material;
        const name = named(hit.object);
        if ((CLEAR.has(m.name) && name !== own) || !seen(hit.object)) continue;
        return { part: name, at: hit.point };
      }
      return null;
    },
  };
}

/** Put the parts where the page puts them: the head at `pos` in Klipper axes, the printer apart by `k`. */
export function pose(m: Packed, pos: readonly [number, number, number], k: number): void {
  const hold = 1 - travel(1, k);
  const [x, y] = [pos[0] * hold, pos[1] * hold];
  for (const [name, a] of Object.entries(APART)) {
    const o = m.part(name);
    const [ex, ey, ez] = apartBy(name, k);
    const rest = o.userData['rest'] as THREE.Vector3;
    o.position.set(rest.x + ex, rest.y + ey, rest.z + ez);
    if (a.yaw) o.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), (a.yaw * Math.PI * travel(a.stage, k)) / 180).multiply(o.userData['turn'] as THREE.Quaternion);
  }
  const put = (name: string, px: number, py: number, pz: number) => {
    const [ex, ey, ez] = apartBy(name, k);
    m.part(name).position.set(px + ex, pz + ey, ez - py);
  };
  put('gantry', 0, KY + y + DIMS.xRod.dy, 0);
  put('toolhead', x, KY + y, NOZZLE_Y);
  put('bed', 0, KY, NOZZLE_Y - pos[2]);
  m.part('chain_mount').visible = k <= 0.02;
  m.root.position.y = LIFT * travel(0, k);
  m.root.updateMatrixWorld(true);
}

/**
 * From the axes of a packed node to those of the part on the page, in mm. The
 * packer stores its quantisation as scale and offset of the node; printer.ts
 * takes both into the mesh.
 */
export function pageMatrix(part: THREE.Object3D): THREE.Matrix4 {
  if (Math.abs(part.scale.x - 1) < 1e-6) return new THREE.Matrix4();
  return new THREE.Matrix4().compose(part.userData['rest'] as THREE.Vector3, part.userData['turn'] as THREE.Quaternion, part.scale);
}

/** Pictures and heights of the bed for which every label has to be right: phones, a tablet, desktops with and without instruments. */
export const PICTURES = [[390, 608], [844, 286], [768, 892], [620, 822], [1020, 822], [1440, 822], [1280, 642], [2560, 1362]] as const;
export const HEIGHTS = [0.2, 30, 83.2, 180] as const;

/** The parts that make the outline of the closed machine. */
const SHELL = ['cover_top', 'panel_left', 'panel_right', 'panel_front', 'panel_rear', 'base_skirt', 'door', 'spool_holder'];

/** The points that make the outline of the machine from any side, closed or taken apart. */
export function outline(m: Packed, apart: boolean): THREE.Vector3[] {
  pose(m, [0, 0, 83.2], apart ? 1 : 0);
  const all = function* (): Generator<THREE.Vector3> {
    const p = new THREE.Vector3();
    for (const o of apart ? [m.root] : SHELL.map((n) => m.part(n))) {
      const meshes: THREE.Mesh[] = [];
      o.traverseVisible((q) => q instanceof THREE.Mesh && meshes.push(q));
      for (const q of meshes) {
        const at = (q.geometry as THREE.BufferGeometry).getAttribute('position');
        for (let i = 0; i < at.count; i++) yield p.fromBufferAttribute(at, i).applyMatrix4(q.matrixWorld);
      }
    }
  };
  return outermost(all());
}

/** Camera of the exploded view in a picture of `w` x `h`. */
export function explodedCamera(points: readonly THREE.Vector3[], [w, h]: readonly [number, number]): THREE.Vector3 {
  const s = SHOTS.find((q) => q.id === 'exploded')!;
  const { target, distance } = fitOutline(points, { az: s.az, el: s.el, fov: FOV, w, h, inset: nameRoom(w, h) });
  return cameraOf(target.toArray(), s.az, s.el, distance);
}

export function cameraOf(target: readonly [number, number, number], az: number, el: number, distance: number): THREE.Vector3 {
  const [a, e] = [THREE.MathUtils.degToRad(az), THREE.MathUtils.degToRad(el)];
  return new THREE.Vector3(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)).multiplyScalar(distance).add(new THREE.Vector3(...target));
}
