// Belts, cable chain and tubes. Belts are drawn from their true path, so the
// teeth pass the pulleys by exactly the length the carriage pulls.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { DIMS, KY } from './dims';
import type { Surface } from './materials';

const B = DIMS.belt;
const R = B.r;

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
function zBeltPath(): PathPoint[] {
  const r = 9.55;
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

/** GT2 belt: 2 mm pitch teeth on the inner face, smooth back. */
export function beltMaterial(base: Surface, offset: { value: number }): Surface {
  const m = base;
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (sh, r) => {
    prev.call(m, sh, r);
    sh.uniforms['uBeltOffset'] = offset;
    sh.vertexShader = `attribute vec3 belt; ${BELT_PARS}\n${sh.vertexShader}`.replace('#include <begin_vertex>', '#include <begin_vertex>\nvBelt = belt;');
    sh.fragmentShader = `${BELT_PARS} uniform float uBeltOffset;\n${sh.fragmentShader}`.replace(
      'roughnessFactor = clamp(',
      `{
	float ph = ( vBelt.x + uBeltOffset ) / ${B.pitch.toFixed(1)};
	float aa = fwidth( ph );
	float w = abs( fract( ph ) - 0.5 ) * 2.0;
	float tooth = mix( smoothstep( 0.35, 0.62, w ), 0.5, smoothstep( 0.3, 0.9, aa ) );
	if ( vBelt.y < -0.5 ) diffuseColor.rgb *= mix( 0.28, 1.35, tooth );
	else diffuseColor.rgb *= mix( 0.86, 1.06, tooth );
	roughnessFactor = 0.62;
	}
	roughnessFactor = clamp(`,
    );
  };
  const key = m.customProgramCacheKey.bind(m);
  m.customProgramCacheKey = () => `${key()}|belt`;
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
    g.setAttribute('aoUv', new THREE.BufferAttribute(new Float32Array(n * 16), 2));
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

/** Cable chain lying flat above the gantry, solved as a pinned link chain. */
export class CableChain {
  readonly links: THREE.InstancedMesh;
  readonly n: number;
  readonly px: Float32Array;
  readonly py: Float32Array;
  private readonly pitch: number;
  private readonly tmp = new THREE.Matrix4();
  private settled = false;

  constructor(geo: THREE.BufferGeometry, mat: THREE.Material) {
    const c = DIMS.chain;
    this.pitch = 10;
    this.n = Math.round(c.length / this.pitch) + 1;
    this.px = new Float32Array(this.n);
    this.py = new Float32Array(this.n);
    for (let i = 0; i < this.n; i++) {
      const t = i / (this.n - 1);
      const a = Math.PI * t;
      this.px[i] = -60 - 80 * Math.sin(a) - 30;
      this.py[i] = 158 - 130 * t;
    }
    this.links = new THREE.InstancedMesh(geo, mat, this.n - 1);
    this.links.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.links.castShadow = this.links.receiveShadow = true;
    this.links.frustumCulled = false;
  }

  update(toolX: number, toolY: number): void {
    const { px, py, n, pitch } = this;
    const ax = DIMS.chain.anchor[0]!;
    const ay = DIMS.chain.anchor[1]!;
    const it = this.settled ? 14 : 400;
    this.settled = true;
    const pin = () => {
      px[0] = ax;
      py[0] = ay;
      px[1] = ax - pitch;
      py[1] = ay;
      px[n - 1] = toolX;
      py[n - 1] = toolY;
      px[n - 2] = toolX - pitch;
      py[n - 2] = toolY;
    };
    for (let k = 0; k < it; k++) {
      pin();
      // Bending stiffness: pull each joint towards the middle of its
      // neighbours when the fold is tighter than the chain allows.
      for (let i = 1; i < n - 1; i++) {
        const mx = (px[i - 1]! + px[i + 1]!) / 2 - px[i]!;
        const my = (py[i - 1]! + py[i + 1]!) / 2 - py[i]!;
        const d = Math.hypot(mx, my);
        const g = 0.12 + 0.6 * Math.min(1, Math.max(0, d - 1.3));
        px[i] = px[i]! + mx * g;
        py[i] = py[i]! + my * g;
        if (px[i]! < -158) px[i] = -158;
        if (py[i]! > 164) py[i] = 164;
        if (py[i]! < -140) py[i] = -140;
      }
      for (let pass = 0; pass < 6; pass++) {
        pin();
        const fwd = pass % 2 === 0;
        for (let q = 0; q < n - 1; q++) {
          const i = fwd ? q : n - 2 - q;
          const dx = px[i + 1]! - px[i]!;
          const dy = py[i + 1]! - py[i]!;
          const l = Math.hypot(dx, dy) || 1e-3;
          const e = ((l - pitch) / l) * 0.5;
          px[i] = px[i]! + dx * e;
          py[i] = py[i]! + dy * e;
          px[i + 1] = px[i + 1]! - dx * e;
          py[i + 1] = py[i + 1]! - dy * e;
        }
      }
    }
    pin();
    const z = DIMS.chain.anchor[2]!;
    for (let i = 0; i < n - 1; i++) {
      const a = Math.atan2(py[i + 1]! - py[i]!, px[i + 1]! - px[i]!);
      this.tmp.makeRotationY(a);
      this.tmp.setPosition((px[i]! + px[i + 1]!) / 2, z, -(py[i]! + py[i + 1]!) / 2);
      this.links.setMatrixAt(i, this.tmp);
    }
    this.links.instanceMatrix.needsUpdate = true;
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
  ) {
    const g = new THREE.BufferGeometry();
    const v = rings * (sides + 1);
    this.pos = new THREE.BufferAttribute(new Float32Array(v * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.nor = new THREE.BufferAttribute(new Float32Array(v * 3), 3).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.pos);
    g.setAttribute('normal', this.nor);
    g.setAttribute('aoUv', new THREE.BufferAttribute(new Float32Array(v * 2), 2));
    const idx: number[] = [];
    for (let i = 0; i < rings - 1; i++)
      for (let k = 0; k < sides; k++) {
        const a = i * (sides + 1) + k;
        idx.push(a, a + 1, a + sides + 1, a + 1, a + sides + 2, a + sides + 1);
      }
    g.setIndex(idx);
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = this.mesh.receiveShadow = true;
  }
  private readonly p = new THREE.Vector3();
  private readonly q = new THREE.Vector3();
  private readonly t = new THREE.Vector3();
  private readonly u = new THREE.Vector3();
  private readonly w = new THREE.Vector3();
  update(points: THREE.Vector3[]): void {
    this.curve.points = points;
    this.u.set(0.1, 1, 0.05).normalize();
    for (let i = 0; i < this.rings; i++) {
      const f = i / (this.rings - 1);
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
        this.pos.setXYZ(o, this.p.x + nx * this.r, this.p.y + ny * this.r, this.p.z + nz * this.r);
      }
    }
    this.pos.needsUpdate = this.nor.needsUpdate = true;
  }
}
