// Belts, cable chain and tubes. Belts are drawn from their true path, so the
// teeth pass the pulleys by exactly the length the carriage pulls.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { DIMS, KY } from './dims';
import { Z_PULLEY } from './drive';
import { HeadLines } from './headlines';
import type { Surface } from './materials';
import { plain } from './plain';

const B = DIMS.belt;
const R = B.r;

/**
 * Meshes made here have no place in a baked atlas: `aoUv` is 0 throughout,
 * which is a dark spot of it. Their surfaces come without baked shade.
 */
export function unplaced(g: THREE.BufferGeometry, mat: THREE.Material): void {
  if ((mat as Partial<Surface>).baked) throw new Error(`Surface "${mat.name}" has baked shade, the mesh no place in it`);
  g.setAttribute('aoUv', new THREE.BufferAttribute(new Float32Array(g.getAttribute('position').count * 2), 2));
}

interface PathPoint {
  x: number;
  y: number;
  /** Outward normal in plan (away from the toothed side). */
  nx: number;
  ny: number;
  s: number;
}

class PlanPath {
  readonly pts: PathPoint[] = [];
  private s = 0;
  line(x0: number, y0: number, x1: number, y1: number, nx: number, ny: number): void {
    this.push(x0, y0, nx, ny);
    this.push(x1, y1, nx, ny);
  }
  /** Arc from angle a0 to a1 (radians); teeth face the centre if inward. */
  arc(cx: number, cy: number, r: number, a0: number, a1: number, inward: boolean, n = 10): void {
    const k = inward ? 1 : -1;
    for (let i = 0; i <= n; i++) {
      const a = a0 + ((a1 - a0) * i) / n;
      this.push(cx + r * Math.cos(a), cy + r * Math.sin(a), Math.cos(a) * k, Math.sin(a) * k);
    }
  }
  private push(x: number, y: number, nx: number, ny: number): void {
    const p = this.pts[this.pts.length - 1];
    if (p) this.s += Math.hypot(x - p.x, y - p.y);
    this.pts.push({ x, y, nx, ny, s: this.s });
  }
  mirror(): void {
    for (const p of this.pts) {
      p.x = -p.x;
      p.nx = -p.nx;
    }
  }
}

/** CoreXY belt whose motor sits rear left; mirror it for the other one. */
export function coreXyPath(x: number, y: number, mirrored: boolean): PathPoint[] {
  const cx = mirrored ? -x : x;
  const yb = KY + y + DIMS.xRod.dy;
  const p = new PlanPath();
  const H = Math.PI / 2;
  p.line(cx - B.clamp, yb, -B.inner + R, yb, 0, 1);
  p.arc(-B.inner + R, yb - R, R, H, 2 * H, true, 6);
  p.line(-B.inner, yb - R, -B.inner, B.front, -1, 0);
  // The front idler touches the smooth back of the belt.
  p.arc(-B.inner - R, B.front, R, 0, -2 * H, false, 12);
  p.line(-B.inner - 2 * R, B.front, -B.inner - 2 * R, B.rear - R, -1, 0);
  p.arc(-B.inner - R, B.rear - R, R, 2 * H, H, true, 6);
  p.line(-B.inner - R, B.rear, B.inner - R, B.rear, 0, 1);
  p.arc(B.inner - R, B.rear - R, R, H, 0, true, 6);
  p.line(B.inner, B.rear - R, B.inner, yb + R, 1, 0);
  p.arc(B.inner - R, yb + R, R, 0, -H, true, 6);
  p.line(B.inner - R, yb, cx + B.clamp, yb, 0, -1);
  if (mirrored) p.mirror();
  return p.pts;
}

/** Closed Z belt under the base, one straight run between each pulley. */
export function zBeltPath(): PathPoint[] {
  const r = Z_PULLEY;
  const m = DIMS.zMotor;
  const [rear, left, right] = DIMS.zScrews as [number[], number[], number[]];
  const c: [number, number][] = [
    [right[0]!, right[1]!],
    [m[0]!, m[1]!],
    [rear[0]!, rear[1]!],
    [left[0]!, left[1]!],
  ];
  const p = new PlanPath();
  for (let i = 0; i < c.length; i++) {
    const a = c[i]!;
    const b = c[(i + 1) % c.length]!;
    const prev = c[(i + c.length - 1) % c.length]!;
    const dir = (u: [number, number], v: [number, number]) => Math.atan2(v[1] - u[1], v[0] - u[0]) - Math.PI / 2;
    const a0 = dir(prev, a);
    let a1 = dir(a, b);
    while (a1 < a0) a1 += 2 * Math.PI;
    p.arc(a[0], a[1], r, a0, a1, true, 10);
    p.line(a[0] + r * Math.cos(a1), a[1] + r * Math.sin(a1), b[0] + r * Math.cos(a1), b[1] + r * Math.sin(a1), Math.cos(a1), Math.sin(a1));
  }
  const first = p.pts[0]!;
  p.pts.push({ ...first, s: p.pts[p.pts.length - 1]!.s });
  return p.pts;
}

const BELT_PARS = /* glsl */ `varying vec3 vBelt;`;

/** GT2 belt: 2 mm pitch teeth on the inner face. */
export function beltMaterial(base: Surface, offset: { value: number }): Surface {
  const m = base;
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (sh, r) => {
    prev.call(m, sh, r);
    if (plain.on) return;
    sh.uniforms['uBeltOffset'] = offset;
    sh.vertexShader = `attribute vec3 belt; ${BELT_PARS}\n${sh.vertexShader}`.replace('#include <begin_vertex>', '#include <begin_vertex>\nvBelt = belt;');
    const swap = (from: string, to: string): void => {
      if (!sh.fragmentShader.includes(from)) throw new Error(`Surface shader changed: "${from}" not found`);
      sh.fragmentShader = sh.fragmentShader.replace(from, to);
    };
    // The path turns over at the front idler, so the winding says nothing about
    // which way a face looks; the normals of Belt.update() do.
    swap('normal *= faceDirection;', '');
    swap('reflectedLight.directSpecular *= mix(', 'reflectedLight.directSpecular *= beltDark; reflectedLight.indirectSpecular *= beltDark;\n\treflectedLight.directSpecular *= mix(');
    swap(
      'roughnessFactor = clamp(',
      `{
	float ph = ( vBelt.x + uBeltOffset ) / ${B.pitch.toFixed(1)};
	float aa = fwidth( ph );
	float w = abs( fract( ph ) - 0.5 ) * 2.0;
	float tooth = mix( smoothstep( 0.35, 0.62, w ), 0.5, smoothstep( 0.3, 0.9, aa ) );
	// Photos show ribs on the side to the front of all four X runs, so the back
	// gets them too, fainter.
	beltDark = mix( 1.0, mix( 0.55, 1.1, tooth ), vBelt.y < -0.5 ? 1.0 : 0.75 );
	diffuseColor.rgb *= beltDark;
	roughnessFactor = 0.62;
	}
	roughnessFactor = clamp(`,
    );
    sh.fragmentShader = `${BELT_PARS} uniform float uBeltOffset; float beltDark = 1.0;\n${sh.fragmentShader}`;
  };
  const key = m.customProgramCacheKey.bind(m);
  m.customProgramCacheKey = () => (plain.on ? key() : `${key()}|belt`);
  return m;
}

export class Belt {
  readonly mesh: THREE.Mesh;
  private readonly pos: THREE.BufferAttribute;
  private readonly nor: THREE.BufferAttribute;
  private readonly belt: THREE.BufferAttribute;

  constructor(
    n: number,
    private readonly z: number,
    private readonly width: number,
    mat: THREE.Material,
  ) {
    // Four faces per ring: back, front (teeth), top and bottom edges.
    const g = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(new Float32Array(n * 8 * 3), 3);
    this.nor = new THREE.BufferAttribute(new Float32Array(n * 8 * 3), 3);
    this.belt = new THREE.BufferAttribute(new Float32Array(n * 8 * 3), 3);
    this.pos.setUsage(THREE.DynamicDrawUsage);
    this.nor.setUsage(THREE.DynamicDrawUsage);
    this.belt.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.pos);
    g.setAttribute('normal', this.nor);
    g.setAttribute('belt', this.belt);
    unplaced(g, mat);
    const idx: number[] = [];
    for (let i = 0; i < n - 1; i++)
      for (let f = 0; f < 4; f++) {
        const a = i * 8 + f * 2;
        idx.push(a, a + 8, a + 1, a + 1, a + 8, a + 9);
      }
    g.setIndex(idx);
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    (mat as THREE.MeshStandardMaterial).side = THREE.DoubleSide;
  }

  update(path: PathPoint[]): void {
    const P = this.pos.array as Float32Array;
    const N = this.nor.array as Float32Array;
    const U = this.belt.array as Float32Array;
    const hw = this.width / 2;
    const back = 0.55;
    const front = -0.75;
    let o = 0;
    for (const p of path) {
      const put = (d: number, z: number, nx: number, ny: number, nz: number, side: number) => {
        P[o] = p.x + p.nx * d;
        P[o + 1] = this.z + z;
        P[o + 2] = -(p.y + p.ny * d);
        N[o] = nx;
        N[o + 1] = nz;
        N[o + 2] = -ny;
        U[o] = p.s;
        U[o + 1] = side;
        U[o + 2] = z;
        o += 3;
      };
      put(back, hw, p.nx, p.ny, 0, 1);
      put(back, -hw, p.nx, p.ny, 0, 1);
      put(front, -hw, -p.nx, -p.ny, 0, -1);
      put(front, hw, -p.nx, -p.ny, 0, -1);
      put(front, hw, 0, 0, 1, 0);
      put(back, hw, 0, 0, 1, 0);
      put(back, -hw, 0, 0, -1, 0);
      put(front, -hw, 0, 0, -1, 0);
    }
    this.pos.needsUpdate = this.nor.needsUpdate = this.belt.needsUpdate = true;
  }
}

export function makeZBelt(mat: THREE.Material): Belt {
  const path = zBeltPath();
  const b = new Belt(path.length, 22, 6, mat);
  b.update(path);
  return b;
}

/** Drag chain, filament tube and head cable above the gantry. */
export class CableChain {
  readonly links: THREE.InstancedMesh;
  readonly group = new THREE.Group();
  readonly lines = new HeadLines();
  private readonly tubes: readonly LiveTube[];
  private readonly tmp = new THREE.Matrix4();
  private at = [NaN, NaN];

  constructor(geo: THREE.BufferGeometry, mat: THREE.Material, hoseMat: THREE.Material, cableMat: THREE.Material) {
    this.links = new THREE.InstancedMesh(geo, mat, this.lines.links);
    this.links.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.links.castShadow = this.links.receiveShadow = true;
    this.links.frustumCulled = false;
    this.tubes = [new LiveTube(150, 10, 2, hoseMat), new LiveTube(120, 9, 2.6, cableMat)];
    this.group.add(this.links, ...this.tubes.map((t) => t.mesh));
  }

  /** Shape for a head position in Klipper coordinates. */
  update(x: number, y: number): void {
    if (x === this.at[0] && y === this.at[1]) return;
    this.at = [x, y];
    const L = this.lines;
    L.solve(x, y);
    const q = L.joints;
    const z = DIMS.chain.anchor[2]!;
    for (let i = 0; i < L.links; i++) {
      // The link's origin is its first pin.
      this.tmp.makeRotationY(Math.atan2(q[2 * i + 3]! - q[2 * i + 1]!, q[2 * i + 2]! - q[2 * i]!));
      this.tmp.setPosition(q[2 * i]!, z, -q[2 * i + 1]!);
      this.links.setMatrixAt(i, this.tmp);
    }
    this.links.instanceMatrix.needsUpdate = true;
    this.tubes[0]!.follow(L.tubeLine);
    this.tubes[1]!.follow(L.cableLine);
  }
}

/** A tube through control points, rebuilt in place every frame. */
export class LiveTube {
  readonly mesh: THREE.Mesh;
  private readonly curve = new THREE.CatmullRomCurve3([], false, 'centripetal');
  private readonly pos: THREE.BufferAttribute;
  private readonly nor: THREE.BufferAttribute;
  constructor(
    private readonly rings: number,
    private readonly sides: number,
    private readonly r: number,
    mat: THREE.Material,
    /** Whether its far end can be seen. */
    private readonly closed = false,
  ) {
    const g = new THREE.BufferGeometry();
    const v = rings * (sides + 1);
    this.pos = new THREE.BufferAttribute(new Float32Array(v * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.nor = new THREE.BufferAttribute(new Float32Array(v * 3), 3).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.pos);
    g.setAttribute('normal', this.nor);
    unplaced(g, mat);
    const idx: number[] = [];
    for (let i = 0; i < rings - 1; i++)
      for (let k = 0; k < sides; k++) {
        const a = i * (sides + 1) + k;
        idx.push(a, a + sides + 1, a + 1, a + 1, a + sides + 1, a + sides + 2);
      }
    g.setIndex(idx);
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = this.mesh.receiveShadow = true;
  }
  /** Control points as x, y, z in Blender axes. */
  follow(line: Float64Array): void {
    for (let i = 0; i * 3 < line.length; i++) (this.own[i] ??= new THREE.Vector3()).set(line[3 * i]!, line[3 * i + 2]!, -line[3 * i + 1]!);
    this.update(this.own);
  }
  private readonly own: THREE.Vector3[] = [];
  private readonly p = new THREE.Vector3();
  private readonly q = new THREE.Vector3();
  private readonly t = new THREE.Vector3();
  private readonly u = new THREE.Vector3();
  private readonly w = new THREE.Vector3();
  update(points: THREE.Vector3[]): void {
    this.curve.points = points;
    this.u.set(0.1, 1, 0.05).normalize();
    for (let i = 0; i < this.rings; i++) {
      const f = this.closed ? Math.min(1, i / (this.rings - 2)) : i / (this.rings - 1);
      const r = this.closed && i === this.rings - 1 ? 0 : this.r;
      this.curve.getPoint(f, this.p);
      this.curve.getPoint(Math.min(1, f + 0.004), this.q);
      if (f + 0.004 <= 1) this.t.subVectors(this.q, this.p).normalize();
      this.w.crossVectors(this.t, this.u).normalize();
      this.u.crossVectors(this.w, this.t).normalize();
      for (let k = 0; k <= this.sides; k++) {
        const a = (k / this.sides) * Math.PI * 2;
        const c = Math.cos(a);
        const s = Math.sin(a);
        const nx = this.w.x * c + this.u.x * s;
        const ny = this.w.y * c + this.u.y * s;
        const nz = this.w.z * c + this.u.z * s;
        const o = i * (this.sides + 1) + k;
        this.nor.setXYZ(o, nx, ny, nz);
        this.pos.setXYZ(o, this.p.x + nx * r, this.p.y + ny * r, this.p.z + nz * r);
      }
    }
    this.pos.needsUpdate = this.nor.needsUpdate = true;
  }
}

/**
 * Flat cable between the slot in the rear wall and the rear edge of the bed.
 * It hangs as a U: down from the slot, a half turn, up to the bed. The length
 * is a guess that keeps the turn between the slot and the floor over the whole
 * Z travel. Photographs show the upper part only.
 */
export class RibbonCable {
  readonly mesh: THREE.Mesh;
  private static readonly ROWS = 30;
  private static readonly WIRES = 14;
  private static readonly LEN = 168;
  private readonly pos: THREE.BufferAttribute;
  private readonly nor: THREE.BufferAttribute;
  private last = NaN;
  /** x is the centre of the cable, the rest are heights and depths in three.js axes. */
  constructor(mat: THREE.Material, private readonly x: number, private readonly wallY: number, private readonly wallZ: number, private readonly bedZ: number) {
    const cols = RibbonCable.WIRES * 4 + 1;
    const n = RibbonCable.ROWS * cols;
    const g = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.nor = new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.pos);
    g.setAttribute('normal', this.nor);
    unplaced(g, mat);
    const idx: number[] = [];
    for (let i = 0; i < RibbonCable.ROWS - 1; i++)
      for (let k = 0; k < cols - 1; k++) {
        const a = i * cols + k;
        idx.push(a, a + cols, a + 1, a + 1, a + cols, a + cols + 1);
      }
    g.setIndex(idx);
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    // One sheet without a back of its own.
    mat.side = THREE.DoubleSide;
  }

  update(bedY: number): void {
    if (Math.abs(bedY - this.last) < 0.05) return;
    this.last = bedY;
    const { ROWS, WIRES, LEN } = RibbonCable;
    const r = (this.bedZ - this.wallZ) / 2;
    const down = Math.max(0, (LEN - Math.PI * r + this.wallY - bedY) / 2);
    const up = Math.max(0, LEN - Math.PI * r - down);
    const cols = WIRES * 4 + 1;
    for (let i = 0; i < ROWS; i++) {
      // Rows: three on each straight, the rest on the turn.
      const f = i < 3 ? (i / 3) * down : i > ROWS - 4 ? down + Math.PI * r + ((i - ROWS + 4) / 3) * up : down + ((i - 3) / (ROWS - 7)) * Math.PI * r;
      let y: number;
      let z: number;
      let a: number;
      if (f <= down) [y, z, a] = [this.wallY - f, this.wallZ, 0];
      else if (f >= down + Math.PI * r) [y, z, a] = [this.wallY - down + (f - down - Math.PI * r), this.bedZ, Math.PI];
      else {
        a = (f - down) / r;
        [y, z] = [this.wallY - down - r * Math.sin(a), this.wallZ + r * (1 - Math.cos(a))];
      }
      // Outward normal of the front side turns with the cable.
      const ny = Math.sin(a);
      const nz = Math.cos(a);
      for (let k = 0; k < cols; k++) {
        const w = ((k % 4) / 4) * Math.PI * 2;
        const h = 0.45 * (1 - Math.cos(w));
        const s = 0.75 * Math.sin(w);
        const o = i * cols + k;
        const l = Math.hypot(1, s);
        this.pos.setXYZ(o, this.x + (k / (cols - 1) - 0.5) * 34, y + ny * h, z + nz * h);
        this.nor.setXYZ(o, -s / l, ny / l, nz / l);
      }
    }
    this.pos.needsUpdate = this.nor.needsUpdate = true;
  }
}
