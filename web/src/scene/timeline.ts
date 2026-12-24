// Turns snapshots and deposition batches into a smooth machine state at a
// render time slightly behind the newest data. The nozzle follows the
// recorded path, so plastic never appears ahead of it.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DepositionBatch, TwinBackend, TwinSnapshot } from '../twin/backend';

export interface TimedRecords {
  count: number;
  /** x, y, z, e_mm, dt_s, temp_c per record, as delivered. */
  f32: Float32Array;
  meta: Uint32Array;
  /** Virtual end time of each record in seconds. */
  tEnd: Float64Array;
}

const KEEP = 4096;

/** Position keyframes in virtual time; a ring that forgets the past. */
export class Track {
  private readonly t = new Float64Array(KEEP);
  private readonly v = new Float64Array(KEEP * 4);
  private head = 0;
  private len = 0;

  clear(): void {
    this.len = 0;
  }

  push(t: number, x: number, y: number, z: number, f: number): void {
    if (this.len > 0) {
      const last = this.t[(this.head + KEEP - 1) % KEEP]!;
      if (t < last) return;
    }
    this.t[this.head] = t;
    this.v.set([x, y, z, f], this.head * 4);
    this.head = (this.head + 1) % KEEP;
    this.len = Math.min(KEEP, this.len + 1);
  }

  /** Linear sample at time t, clamped to the known range. */
  sample(t: number, out: Float64Array): boolean {
    if (this.len === 0) return false;
    const start = this.head + KEEP - this.len;
    let lo = 0;
    let hi = this.len - 1;
    if (t <= this.t[start % KEEP]!) hi = 0;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.t[(start + mid) % KEEP]! < t) lo = mid + 1;
      else hi = mid;
    }
    const b = (start + hi) % KEEP;
    const a = hi > 0 ? (start + hi - 1) % KEEP : b;
    const ta = this.t[a]!;
    const tb = this.t[b]!;
    const k = tb > ta ? Math.min(1, Math.max(0, (t - ta) / (tb - ta))) : 1;
    for (let i = 0; i < 4; i++) out[i] = this.v[a * 4 + i]! + (this.v[b * 4 + i]! - this.v[a * 4 + i]!) * k;
    return true;
  }
}

export class Timeline {
  /** Virtual time currently on screen, seconds. */
  now = 0;
  latest: TwinSnapshot | null = null;
  readonly steps = new Float64Array(4);
  readonly pose = new Float64Array(4);
  private prev: TwinSnapshot | null = null;
  private readonly track = new Track();
  private pending: DepositionBatch[] = [];
  private interval = 0.03;
  private off: () => void;
  private started = false;
  onRecords: ((r: TimedRecords) => void) | null = null;
  onReset: (() => void) | null = null;
  private lastEnd = 0;
  private wallSince = 0;

  constructor(private readonly twin: TwinBackend) {
    this.off = twin.onDeposition((b) => {
      this.pending.push({ count: b.count, f32: b.f32.slice(0, b.count * 6), meta: b.meta.slice(0, b.count) });
    });
  }

  dispose(): void {
    this.off();
    this.pending = [];
  }

  /** The records from here on do not continue the earlier ones. */
  reset(): void {
    this.pending = [];
    this.track.clear();
    this.prev = null;
    // Of another run: its hot nozzle is not that of the printer that shows now.
    this.latest = null;
    this.started = false;
    this.lastEnd = 0;
    this.onReset?.();
  }

  /** Call once per animation frame with the wall time since the last call. */
  tick(dtWall: number): void {
    const s = this.twin.snapshot();
    if (!s) return;
    const vt = Number(s.vtimeNs) / 1e9;
    this.wallSince += dtWall;
    const old = this.latest ? Number(this.latest.vtimeNs) / 1e9 : vt;
    if (vt < old - 1e-3) {
      // A replay was rewound or the machine restarted.
      this.track.clear();
      this.prev = null;
      this.latest = null;
      this.started = false;
      this.lastEnd = 0;
      this.onReset?.();
    }
    if (vt !== old || !this.latest) {
      this.flush(vt, s);
      this.track.push(vt, s.pos[0], s.pos[1], s.pos[2], s.filamentMm);
      if (this.latest && this.wallSince < 0.5) this.interval += ((vt - old) - this.interval) * 0.15;
      this.wallSince = 0;
      this.prev = this.latest ?? s;
      this.latest = s;
    }
    const target = vt - Math.min(0.25, Math.max(0.004, this.interval * 1.6));
    if (!this.started || Math.abs(target - this.now) > Math.max(0.6, this.interval * 6)) {
      this.now = target;
      this.started = true;
    } else {
      this.now += dtWall * s.timeRatio;
      this.now += (target - this.now) * Math.min(1, dtWall * 6);
      this.now = Math.min(this.now, vt);
    }
    this.track.sample(this.now, this.pose);
    const p = this.prev ?? s;
    const t0 = Number(p.vtimeNs) / 1e9;
    const k = vt > t0 ? Math.min(1, Math.max(0, (this.now - t0) / (vt - t0))) : 1;
    for (let i = 0; i < 4; i++) this.steps[i] = p.motorSteps[i]! + (s.motorSteps[i]! - p.motorSteps[i]!) * k;
  }

  private flush(vt: number, s: TwinSnapshot): void {
    if (this.pending.length === 0) return;
    let n = 0;
    for (const b of this.pending) n += b.count;
    const f32 = new Float32Array(n * 6);
    const meta = new Uint32Array(n);
    let o = 0;
    for (const b of this.pending) {
      f32.set(b.f32, o * 6);
      meta.set(b.meta, o);
      o += b.count;
    }
    this.pending = [];
    // Batches carry durations only: the newest record ends now, the others
    // count back from it.
    const tEnd = new Float64Array(n);
    let t = vt;
    for (let i = n - 1; i >= 0; i--) {
      tEnd[i] = t;
      t -= f32[i * 6 + 4]!;
    }
    for (let i = 0; i < n; i++) {
      if (tEnd[i]! < this.lastEnd) tEnd[i] = this.lastEnd;
      this.lastEnd = tEnd[i]!;
    }
    let fil = this.latest ? this.latest.filamentMm : s.filamentMm;
    const from = Math.max(0, n - 1500);
    for (let i = from; i < n; i++) {
      fil += Math.max(0, f32[i * 6 + 3]!);
      this.track.push(tEnd[i]!, f32[i * 6]!, f32[i * 6 + 1]!, f32[i * 6 + 2]!, Math.min(fil, s.filamentMm));
    }
    this.onRecords?.({ count: n, f32, meta, tEnd });
  }
}
