// The spool behind the printer in the picture: the loose strand, the layer in
// use, the one below, and the faces beside the flanges. How the turns lie comes
// from turns.ts, how the spool turns and the strand hangs from strand.ts.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { DIMS } from './dims';
import { makeSurface, shared, type Surface, type SurfaceTextures } from './materials';
import { LiveTube, unplaced } from './motion';
import { plain } from './plain';
import { INSIDE, NODES, OUTER, Strand, Unrolling } from './strand';
import { AROUND, AROUND_ENDS, EDGE, ends, LAYER, layerOf, LEVELS, THICK, toneAt, tones, TURNS } from './turns';
import { WOUND } from './wound';

/** Corners over the outer side of a strand; in software every small triangle costs. */
const OVER = 6;
const OVER_PLAIN = 4;
/** The loose strand begins as a part of its turn: this many points, this part of a turn apart. */
const HELD = 6;
const STEP = 0.013;
const SIDES = 12;
/** Where no layer ends, mm. */
const NO_EDGE = 1e4;

function mesh(g: THREE.BufferGeometry, mat: Surface): THREE.Mesh {
  unplaced(g, mat);
  const m = new THREE.Mesh(g, mat);
  m.receiveShadow = true;
  return m;
}

/** A whole layer as one strand, from its first turn on. It begins at +EDGE. */
export function layerGeometry(kind: number, over = OVER): THREE.BufferGeometry {
  const lies = layerOf(kind);
  const tone = tones(kind);
  const rows = TURNS * AROUND + 1;
  const pos = new Float32Array(rows * over * 3);
  const nor = new Float32Array(rows * over * 3);
  const turn = new Float32Array(rows * over * 4);
  const index: number[] = [];
  for (let i = 0; i < rows; i++) {
    const { at, lift } = lies.at(i / AROUND);
    const a = (2 * Math.PI * i) / AROUND;
    for (let k = 0; k < over; k++) {
      const b = (k / (over - 1) - 0.5) * Math.PI * 1.1;
      const c = i * over + k;
      const n = [Math.cos(b) * Math.cos(a), Math.cos(b) * Math.sin(a), Math.sin(b)] as const;
      nor.set(n, 3 * c);
      const r = OUTER + lift + (THICK / 2) * Math.cos(b);
      pos.set([r * Math.cos(a), r * Math.sin(a), EDGE - at + (THICK / 2) * n[2]], 3 * c);
      turn.set([b, 1, tone[i]!, 1], 4 * c);
      if (i > 0 && k > 0) index.push(c - over - 1, c - 1, c, c - over - 1, c, c - over);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('turn', new THREE.BufferAttribute(turn, 4));
  g.setIndex(index);
  return g;
}

/** Both faces beside the flanges, up to layer `first`; the shader draws the turns on them. */
function faces(first: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const turn: number[] = [];
  const index: number[] = [];
  const n = 96;
  const rim = OUTER - (first - 0.6) * LAYER;
  for (const side of [1, -1]) for (let i = 0; i <= n; i++) for (const r of [30, rim]) {
    const a = (2 * Math.PI * i) / n;
    const c = pos.length / 3;
    // The rim of a ring of flat pieces lies inside the circle.
    const out = r > 30 ? r / Math.cos(Math.PI / n) : r;
    pos.push(out * Math.cos(a), out * Math.sin(a), side * (EDGE + THICK / 2));
    nor.push(0, 0, side);
    turn.push(side, 1, 1, 1);
    if (i > 0 && r > 30) index.push(...(side > 0 ? [c - 3, c - 2, c, c - 3, c, c - 1] : [c - 3, c, c - 2, c - 3, c - 1, c]));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('turn', new THREE.Float32BufferAttribute(turn, 4));
  g.setIndex(index);
  return g;
}

/** What is wound below the two layers that are drawn; also what casts the shadow of the winding. */
export function core(): THREE.BufferGeometry {
  // Below the edges of the strands above it, also in the middle of its flat pieces.
  const r = OUTER - LAYER - 0.35;
  // The shade of the flanges is worked out per corner, so there are some between them.
  const g = new THREE.CylinderGeometry(r, r, 2 * EDGE + 1, AROUND, 32, true).rotateX(Math.PI / 2);
  g.setAttribute('turn', coreTurn(g, 0));
  return g;
}

/** For `turn` of the core, which is mirrored as the layer below: tone of the layer in use, even or odd, and in x of the one below. */
function coreTurn(g: THREE.BufferGeometry, kind: number): THREE.BufferAttribute {
  const p = g.getAttribute('position');
  const turn = new Float32Array(4 * p.count).fill(1);
  for (let i = 0; i < p.count; i++) {
    const angle = Math.atan2(p.getY(i), p.getX(i)) / (2 * Math.PI);
    const part = angle - Math.floor(angle);
    turn[4 * i] = toneAt(kind + 1, part, EDGE - p.getZ(i));
    turn[4 * i + 2] = toneAt(kind, part, EDGE + p.getZ(i));
  }
  return new THREE.BufferAttribute(turn, 4);
}

export class Spool {
  /** Everything made of filament. The first is the loose strand. */
  readonly made: readonly THREE.Mesh[];
  private readonly tube: LiveTube;
  private readonly held: THREE.BufferAttribute;
  /** Even and odd layers. */
  private readonly layers: readonly THREE.Mesh[];
  private readonly core: THREE.Mesh;
  /** Its attribute `turn` under an even and an odd layer. */
  private readonly coreTurns: readonly THREE.BufferAttribute[];
  private readonly beside: THREE.Mesh;
  /** Outermost layer that `beside` shows. */
  private first = 1;
  private readonly over = plain.on ? OVER_PLAIN : OVER;
  private readonly unrolling = new Unrolling();
  private readonly strand = new Strand();
  private readonly points = Array.from({ length: HELD + NODES + INSIDE.length }, () => new THREE.Vector3());

  /** `node` turns. */
  constructor(private readonly node: THREE.Object3D, printer: THREE.Object3D, textures: SurfaceTextures) {
    if (!shared.tEnds.value) {
      const t = new THREE.DataTexture(ends(), AROUND_ENDS, 2 * LEVELS);
      t.wrapS = THREE.RepeatWrapping;
      t.magFilter = t.minFilter = THREE.LinearFilter;
      t.needsUpdate = true;
      shared.tEnds.value = t;
    }
    const mat = (wound: number) => makeSurface('filament', textures, null, { inside: false, wound });
    const turns = mat(WOUND.turns);
    this.tube = new LiveTube(96, SIDES, THICK / 2, turns, true);
    this.held = new THREE.BufferAttribute(new Float32Array(4 * this.tube.mesh.geometry.getAttribute('position').count), 4).setUsage(THREE.DynamicDrawUsage);
    this.tube.mesh.geometry.setAttribute('turn', this.held);
    this.tube.mesh.position.set(DIMS.spool.x, DIMS.spool.z - 12, -DIMS.spool.y);
    printer.add(this.tube.mesh);
    const wound = new THREE.Group();
    // A layer begins where the strand leaves the last whole turn: the start is half a turn from there.
    wound.rotation.z = Math.PI * TURNS;
    this.layers = [0, 1].map((k) => mesh(layerGeometry(k, this.over), mat(WOUND.turns)));
    this.core = mesh(core(), mat(WOUND.below));
    this.coreTurns = [0, 1].map((k) => coreTurn(this.core.geometry, k));
    this.core.castShadow = true;
    this.core.renderOrder = 2;
    this.beside = mesh(faces(this.first), mat(WOUND.ends));
    wound.add(...this.layers, this.core, this.beside);
    node.add(wound);
    this.made = [this.tube.mesh, ...this.layers, this.core, this.beside];
  }

  /** What tells one picture from the next. */
  get state(): readonly number[] {
    return [this.unrolling.out, this.unrolling.drawn];
  }

  set color(c: THREE.ColorRepresentation) {
    for (const m of this.made) (m.material as Surface).color.set(c);
  }

  update(fed: number, present: boolean, dt: number): void {
    const u = this.unrolling;
    u.update(fed, present, dt);
    const { layer, radius, lift, lay, side, left, angle } = u.wound;
    this.node.rotation.z = angle;
    const draw = (n: number, r: number, turns: number) => {
      const m = this.layers[n % 2]!;
      m.scale.set(r / OUTER, r / OUTER, n % 2 === 0 ? 1 : -1);
      // After what hides it, which saves shading it. The layer in use stays sorted by distance, as the printer may hide it, too.
      m.renderOrder = n === layer ? 0 : 1;
      // The layer below is in the shade of the edge where the one in use ends. Its own side is mirrored.
      (m.material as Surface).edge.value = n === layer ? NO_EDGE : -side * lay;
      m.geometry.setDrawRange(0, Math.floor(Math.min(TURNS, turns) * AROUND) * (this.over - 1) * 6);
    };
    draw(layer, radius, left);
    // Of the layer below is seen what the one in use has left, and a little under its edge.
    draw(layer + 1, radius - LAYER, TURNS - left + 3);
    const under = (radius - LAYER) / (OUTER - LAYER);
    this.core.geometry.setAttribute('turn', this.coreTurns[layer % 2]!);
    this.core.scale.set(under, under, -side);
    (this.core.material as Surface).edge.value = -side * lay;
    if (this.first !== layer + 1) {
      // An outline, not a test per pixel: that would make a software renderer shade what is hidden, too.
      this.first = shared.uFirst.value = layer + 1;
      this.beside.geometry.dispose();
      const g = faces(this.first);
      unplaced(g, this.beside.material as Surface);
      this.beside.geometry = g;
    }
    this.strand.solve(u.length, radius + lift, lay);
    this.draw(u.shown, layer, radius, side, left);
  }

  /** The last turn from a little before it leaves the winding, and `length` mm of strand from there. */
  private draw(length: number, layer: number, radius: number, side: number, left: number): void {
    const { p } = this.strand;
    const pts = this.points;
    for (let i = 0; i < HELD; i++) {
      const before = (HELD - i) * STEP;
      const { at, lift } = layerOf(layer).at(Math.max(0, left - before));
      const a = -2 * Math.PI * before;
      pts[i]!.set((radius + lift) * Math.cos(a), (radius + lift) * Math.sin(a), side * (EDGE - at));
    }
    for (let i = 0; i < NODES; i++) pts[HELD + i]!.set(p[3 * i]!, p[3 * i + 1]!, p[3 * i + 2]!);
    INSIDE.forEach((at, i) => pts[HELD + NODES + i]!.set(...at));
    let n = HELD + 1;
    for (; n < pts.length; n++) {
      const d = pts[n]!.distanceTo(pts[n - 1]!);
      if (d >= length) {
        pts[n]!.lerpVectors(pts[n - 1]!, pts[n]!, Math.max(0.05, length / d));
        break;
      }
      length -= d;
    }
    this.tube.update(pts.slice(0, n + 1));
    this.hold(radius, tones(layer)[Math.floor(left * AROUND)]!);
  }

  /** The strand has the light of its turn where it lies on the spool, and less of that the higher it is. */
  private hold(radius: number, tone: number): void {
    const g = this.tube.mesh.geometry;
    const [pos, nor] = [g.getAttribute('position'), g.getAttribute('normal')];
    for (let i = 0; i < pos.count; i++) {
      const [nx, ny] = [nor.getX(i), nor.getY(i)];
      const x = pos.getX(i) - (nx * THICK) / 2;
      const y = pos.getY(i) - (ny * THICK) / 2;
      const r = Math.hypot(x, y);
      const out = Math.min(1, Math.max(-1, (nx * x + ny * y) / r));
      // From afar it goes over to its turn much more slowly, or it would be a line that ends.
      const far = 1 - THREE.MathUtils.smoothstep(r - radius, 0.3, 14 * THICK);
      this.held.setXYZW(i, Math.acos(out), 1 - THREE.MathUtils.smoothstep(r - radius, 0.3, 1.6 * THICK), tone, far);
    }
    this.held.needsUpdate = true;
  }
}
