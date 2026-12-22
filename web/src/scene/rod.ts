// A planar chain of rigid links that bends as little as it can: the discrete
// elastic rod with fixed ends. Used for the drag chain and the filament tube.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Limits for the joints. Each is felt from a little before it is reached. */
export interface Limits {
  /** Side and rear wall for the joint pins, mm. */
  xMin: number;
  yMax: number;
  /** Smallest bend radius, mm. */
  radius: number;
  /** Round obstacle for the first half of the joints: x, y and radius, mm. */
  post: [number, number, number];
  /** Joint angle at which the links stop a bend to the right, radians. */
  back: number;
}

const WALL_SOFT = 5;
const WALL_PUSH = 0.004;
const POST_PUSH = 0.003;
const BEND_SOFT = 0.08;
const BEND_PUSH = 200;
const BACK_PUSH = 100;

/**
 * Minimises the sum of stiffness times squared joint angle, measured from a
 * rest shape, for a chain with given end points and end directions. Links keep
 * their length exactly, because the unknowns are their headings.
 */
export class Rod {
  /** Bending stiffness of the joints: before each link, and after the last. */
  readonly k: Float64Array;
  /** Joint angles without bending stress; straight unless set. */
  readonly rest: Float64Array;
  /** Joint positions x, y after `solve`; joint 0 is the start. */
  readonly p: Float64Array;
  private readonly m: Float64Array;
  private readonly rx: Float64Array;
  private readonly ry: Float64Array;
  private readonly bend: number;

  constructor(
    /** Link length, mm. */
    public pitch: number,
    readonly n: number,
    stiffness: (joint: number) => number = () => 1,
    public limits: Limits | null = null,
  ) {
    this.k = Float64Array.from({ length: n + 1 }, (_, i) => stiffness(i));
    this.rest = new Float64Array(n + 1);
    this.p = new Float64Array(2 * n + 2);
    this.m = new Float64Array((n + 2) * (n + 3));
    this.rx = new Float64Array(n);
    this.ry = new Float64Array(n);
    this.bend = limits ? 2 * Math.asin(pitch / 2 / limits.radius) : 0;
  }

  private place(ax: number, ay: number, th: Float64Array): void {
    const { n, p, rx, ry } = this;
    p[0] = ax;
    p[1] = ay;
    for (let i = 0; i < n; i++) {
      rx[i] = this.pitch * Math.cos(th[i]!);
      ry[i] = this.pitch * Math.sin(th[i]!);
      p[2 * i + 2] = p[2 * i]! + rx[i]!;
      p[2 * i + 3] = p[2 * i + 1]! + ry[i]!;
    }
  }

  /**
   * Newton steps on the stationarity and end-point equations. `s` holds the
   * first guess: n headings and the two end forces; it receives the solution.
   * h0 and h1 are the directions before the first and after the last joint.
   * Returns the last step in radians; above 1e-6 means it did not converge.
   */
  solve(ax: number, ay: number, h0: number, bx: number, by: number, h1: number, s: Float64Array): number {
    const { n, k, p, m, rx, ry, limits } = this;
    const N = n + 2;
    const W = N + 1;
    let step = 1;
    for (let it = 0; it < 80 && step > 1e-10; it++) {
      this.place(ax, ay, s);
      const lx = s[n]!;
      const ly = s[n + 1]!;
      m.fill(0);
      for (let i = 0; i <= n; i++) {
        // Joint i turns from link i - 1 to link i.
        const d = (i < n ? s[i]! : h1) - (i > 0 ? s[i - 1]! : h0);
        let t = k[i]! * (d - this.rest[i]!);
        let c = k[i]!;
        const over = limits ? Math.abs(d) - this.bend + BEND_SOFT : 0;
        if (over > 0) {
          t += Math.sign(d) * BEND_PUSH * over * over;
          c += 2 * BEND_PUSH * over;
        }
        const back = limits ? -d - limits.back : 0;
        if (back > 0) {
          t -= BACK_PUSH * back * back;
          c += 2 * BACK_PUSH * back;
        }
        if (i < n) {
          m[i * W + i] = m[i * W + i]! + c;
          m[i * W + N] = m[i * W + N]! - t;
        }
        if (i > 0) {
          m[(i - 1) * W + i - 1] = m[(i - 1) * W + i - 1]! + c;
          m[(i - 1) * W + N] = m[(i - 1) * W + N]! + t;
        }
        if (i > 0 && i < n) m[i * W + i - 1] = m[(i - 1) * W + i] = -c;
      }
      // Contact force and stiffness of all joints behind link i.
      let fx = lx;
      let fy = ly;
      let sx = 0;
      let sy = 0;
      let sc = 0;
      for (let i = n - 1; i >= 0; i--) {
        if (limits && i < n - 1) {
          const dx = limits.xMin + WALL_SOFT - p[2 * i + 2]!;
          const dy = p[2 * i + 3]! - limits.yMax + WALL_SOFT;
          if (dx > 0) {
            fx -= WALL_PUSH * dx * dx;
            sx += 2 * WALL_PUSH * dx;
          }
          if (dy > 0) {
            fy += WALL_PUSH * dy * dy;
            sy += 2 * WALL_PUSH * dy;
          }
        }
        if (limits && i < n / 2) {
          const [cx, cy, r] = limits.post;
          const ux = p[2 * i + 2]! - cx;
          const uy = p[2 * i + 3]! - cy;
          const d = Math.hypot(ux, uy);
          if (d < r) {
            const f = (POST_PUSH * (r - d) ** 2) / d;
            const c = (2 * POST_PUSH * (r - d)) / (d * d);
            fx -= f * ux;
            fy -= f * uy;
            sx += c * ux * ux;
            sy += c * uy * uy;
            sc += c * ux * uy;
          }
        }
        const row = i * W;
        const nx = -ry[i]!;
        const ny = rx[i]!;
        m[row + i] = m[row + i]! - fx * rx[i]! - fy * ry[i]!;
        for (let j = 0; j <= i && (sx || sy); j++) {
          const h = (sx * nx + sc * ny) * -ry[j]! + (sy * ny + sc * nx) * rx[j]!;
          m[row + j] = m[row + j]! + h;
          if (j < i) m[j * W + i] = m[j * W + i]! + h;
        }
        m[row + n] = m[n * W + i] = nx;
        m[row + n + 1] = m[(n + 1) * W + i] = ny;
        m[row + N] = m[row + N]! - fx * nx - fy * ny;
      }
      m[n * W + N] = bx - p[2 * n]!;
      m[(n + 1) * W + N] = by - p[2 * n + 1]!;
      if (!eliminate(m, N)) return 1;
      step = 0;
      for (let i = 0; i < n; i++) step = Math.max(step, Math.abs(m[i * W + N]!));
      // Shorter steps break a cycle across the edge of a limit.
      const f = Math.min(1, 0.3 / step) * (it > 20 ? 0.5 : 1);
      for (let i = 0; i < N; i++) s[i] = s[i]! + f * m[i * W + N]!;
    }
    this.place(ax, ay, s);
    return step;
  }
}

/** Gauss-Jordan on an N by N+1 system, in place; false if singular. */
function eliminate(m: Float64Array, N: number): boolean {
  const W = N + 1;
  for (let c = 0; c < N; c++) {
    let b = c;
    for (let r = c + 1; r < N; r++) if (Math.abs(m[r * W + c]!) > Math.abs(m[b * W + c]!)) b = r;
    const d = m[b * W + c]!;
    if (Math.abs(d) < 1e-14) return false;
    for (let j = c; j < W; j++) {
      const t = m[b * W + j]!;
      m[b * W + j] = m[c * W + j]!;
      m[c * W + j] = t / d;
    }
    for (let r = 0; r < N; r++) {
      const f = r === c ? 0 : m[r * W + c]!;
      if (f === 0) continue;
      for (let j = c; j < W; j++) m[r * W + j] = m[r * W + j]! - f * m[c * W + j]!;
    }
  }
  return true;
}
