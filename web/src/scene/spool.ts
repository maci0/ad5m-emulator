// The spool behind the printer in the picture: strand, layer in use, rotation.
// The numbers come from strand.ts.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { DIMS } from './dims';
import type { Surface } from './materials';
import { LiveTube, unplaced } from './motion';
import { INSIDE, NODES, Strand, THICK, TURNS, Unrolling, winding } from './strand';

const OUTER = winding(0).radius;
/** Steps around the spool, and corners over the outer half of a strand. */
const AROUND = 60;
const OVER = 5;

/**
 * The layer in use, strand by strand, from the leaving point backwards. A helix
 * that turns looks like one that moves along its axis, so it does only that.
 */
function layer(mat: THREE.Material): THREE.Mesh {
  const rows = TURNS * AROUND + 1;
  const pos = new Float32Array(rows * OVER * 3);
  const nor = new Float32Array(rows * OVER * 3);
  const index: number[] = [];
  for (let i = 0; i < rows; i++) {
    const a = (-2 * Math.PI * i) / AROUND;
    const z = (i / AROUND) * THICK * (1 - 1 / TURNS);
    for (let k = 0; k < OVER; k++) {
      const b = (k / (OVER - 1) - 0.5) * Math.PI * 1.1;
      const n = [Math.cos(b) * Math.cos(a), Math.cos(b) * Math.sin(a), Math.sin(b)] as const;
      nor.set(n, 3 * (i * OVER + k));
      const r = OUTER + (THICK / 2) * Math.cos(b);
      pos.set([r * Math.cos(a), r * Math.sin(a), z + (THICK / 2) * n[2]], 3 * (i * OVER + k));
      if (i === 0 || k === 0) continue;
      const c = i * OVER + k;
      index.push(c - OVER - 1, c - 1, c - OVER, c - OVER, c - 1, c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setIndex(index);
  unplaced(g, mat);
  const m = new THREE.Mesh(g, mat);
  m.receiveShadow = true;
  return m;
}

export class Spool {
  /** Strand and layer in use; both have the colour of the spool. */
  readonly made: readonly THREE.Mesh[];
  private readonly tube: LiveTube;
  private readonly layer: THREE.Mesh;
  private readonly below: THREE.Object3D;
  private readonly unrolling = new Unrolling();
  private readonly strand = new Strand();
  private readonly points = Array.from({ length: NODES + INSIDE.length }, () => new THREE.Vector3());

  /** `node` turns; `mat` is a surface without baked shade. */
  constructor(private readonly node: THREE.Object3D, printer: THREE.Object3D, mat: Surface) {
    this.tube = new LiveTube(72, 8, THICK / 2, mat, true);
    this.tube.mesh.position.set(DIMS.spool.x, DIMS.spool.z - 12, -DIMS.spool.y);
    printer.add(this.tube.mesh);
    this.layer = layer(mat);
    this.layer.position.copy(node.position);
    node.parent!.add(this.layer);
    const below = node.children.find((o) => o instanceof THREE.Mesh && (o.material as Surface).name === 'filament');
    if (!below) throw new Error('The spool of the model has no winding');
    this.below = below;
    this.made = [this.tube.mesh, this.layer];
  }

  /** What tells one picture from the next. */
  get state(): readonly number[] {
    return [this.unrolling.out, this.unrolling.drawn];
  }

  update(fed: number, present: boolean, dt: number): void {
    const u = this.unrolling;
    u.update(fed, present, dt);
    const { radius, lay, side, left, angle } = u.wound;
    this.node.rotation.z = angle;
    this.layer.scale.set(radius / OUTER, radius / OUTER, side);
    this.layer.position.z = this.node.position.z + lay;
    this.layer.geometry.setDrawRange(0, Math.floor(left * AROUND) * (OVER - 1) * 6);
    const under = radius / OUTER;
    this.below.scale.set(under, under, 1);
    this.strand.solve(u.length, radius, lay);
    this.draw(u.shown);
  }

  /** Strand up to `length` mm from the winding, into the tube. */
  private draw(length: number): void {
    const { p } = this.strand;
    const pts = this.points;
    for (let i = 0; i < NODES; i++) pts[i]!.set(p[3 * i]!, p[3 * i + 1]!, p[3 * i + 2]!);
    INSIDE.forEach((at, i) => pts[NODES + i]!.set(...at));
    let n = 1;
    for (; n < pts.length; n++) {
      const d = pts[n]!.distanceTo(pts[n - 1]!);
      if (d >= length) {
        pts[n]!.lerpVectors(pts[n - 1]!, pts[n]!, Math.max(0.05, length / d));
        break;
      }
      length -= d;
    }
    this.tube.update(pts.slice(0, n + 1));
  }
}
