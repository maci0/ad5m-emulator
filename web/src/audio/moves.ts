// Speeds of the four motors from the records of the nozzle's path. A snapshot
// per picture shows one unsigned step rate every 16 ms; the records hold every
// move and every change of direction down to 2 ms.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Motors in the order of the snapshot: A, B, Z, extruder. */
export const AXES = 4;
/** Numbers per piece: begin, end, then speed at the begin, mean speed, speed at the end of each motor. */
export const PIECE = 2 + AXES * 3;

/** Full steps per mm: 200 a turn over rotation_distance 40, 40, 8 and 4.7 (stock printer.base.cfg, printer.cfg). */
export const STEPS_PER_MM = [5, 5, 25, 200 / 4.7] as const;
/** Positions are whole microsteps, 16 to a full step. */
const GRAIN = 1 / 16;
/** A record is closed after at most 10 ms; until then nothing tells of its move. */
const OPEN = 0.012;
/** Full steps/s that a motor can lose within a record: homing and probing. */
const SLOW = 520;
/** Records older than this are the past of a jump, not something to hear. */
const RECENT = 1;

interface Rec {
  begin: number;
  end: number;
  mean: Float64Array;
}

/** What the records of a batch are to `TimedRecords`: x, y, z, e_mm, dt_s, temp_c each. */
export interface PathRecords {
  readonly count: number;
  readonly f32: Float32Array;
}

/** Turns batches of records into pieces of motion with speeds that join. */
export class Moves {
  /** Up to this machine time the motion is known; nothing moves where no piece says so. */
  until = -Infinity;
  private readonly at = new Float64Array(3);
  private placed = false;
  private readonly hold = new Float64Array(AXES);
  private readonly owed = new Float64Array(AXES);
  /** The newest record: how it ends depends on the next. */
  private last: Rec | null = null;
  private readonly entry = new Float64Array(AXES);
  private clock = -Infinity;
  /** The last piece had the speed of the one before it, which was `before`. */
  private even = false;
  private before = 0;

  reset(): void {
    this.until = this.clock = -Infinity;
    this.placed = this.even = false;
    this.before = 0;
    this.last = null;
    this.hold.fill(0);
    this.owed.fill(0);
    this.entry.fill(0);
  }

  /**
   * The records that ended up to machine time `now` (s), as pieces for the
   * sound engine. Call it once per picture, also without records.
   */
  add(r: PathRecords | null, now: number): Float64Array {
    const out: number[] = [];
    if (r && r.count > 0) this.batch(r, now, out);
    if (this.last && now - this.clock > OPEN) this.close(null, out);
    this.until = Math.max(this.until, this.last ? this.last.begin : now - OPEN);
    return Float64Array.from(out);
  }

  private batch(r: PathRecords, now: number, out: number[]): void {
    let from = r.count;
    let span = 0;
    while (from > 0 && span < RECENT) span += r.f32[--from * 6 + 4]!;
    if (from > 0) {
      // The past of a jump: only where it left the nozzle matters.
      this.close(null, out);
      this.at.set(r.f32.subarray((from - 1) * 6, (from - 1) * 6 + 3));
      this.placed = true;
      this.clock = -Infinity;
    }
    // Batches carry durations only. Records follow each other without a rest, and
    // the newest ended up to 10 ms ago or, read a little later than the state, up
    // to 5 ms after it. What does not fit that by more was a rest, or a jump.
    let t = this.clock;
    let slack = Math.min(Math.max(t + span, now - 0.0102), now + 0.006) - (t + span);
    if (Math.abs(slack) > 0.02) {
      t = Math.max(now - 0.004 - span, Math.min(this.clock, now - span));
      slack = 0;
    }
    for (let i = from; i < r.count; i++) {
      const o = i * 6;
      const dt = r.f32[o + 4]!;
      const x = r.f32[o]!;
      const y = r.f32[o + 1]!;
      const z = r.f32[o + 2]!;
      if (!(dt > 0)) continue;
      const dx = this.placed ? x - this.at[0]! : 0;
      const dy = this.placed ? y - this.at[1]! : 0;
      const dz = this.placed ? z - this.at[2]! : 0;
      this.at[0] = x;
      this.at[1] = y;
      this.at[2] = z;
      this.placed = true;
      const mean = new Float64Array(AXES);
      // CoreXY: motor A turns with x + y, motor B with x - y.
      const way = [dx + dy, dx - dy, dz, r.f32[o + 3]!];
      for (let k = 0; k < AXES; k++) mean[k] = this.steady(k, way[k]! * STEPS_PER_MM[k]!, dt);
      let begin = t;
      if (this.last && begin > this.last.end + 1e-4) {
        // A late batch of a move that goes on is no rest.
        if (alike(this.last.mean, mean)) begin = this.last.end;
        else this.close(null, out);
      }
      // A clock that was off is put right within one record.
      const fit = Math.max(slack, -dt / 2);
      slack -= fit;
      t += dt + fit;
      const rec: Rec = { begin, end: t, mean };
      if (this.last) this.close(rec, out);
      this.last = rec;
      this.clock = t;
    }
  }

  /**
   * The mean speed of a record without the grain of the microsteps, which would
   * be heard as a rattle of 100 Hz: small differences are made up slowly.
   */
  private steady(k: number, way: number, dt: number): number {
    const due = way + this.owed[k]!;
    const miss = due - this.hold[k]! * dt;
    let v = due / dt;
    if (Math.abs(miss) < 2.5 * GRAIN && Math.abs(this.hold[k]! * dt) > 4 * GRAIN) v = this.hold[k]! + (0.15 * miss) / dt;
    this.owed[k] = due - v * dt;
    this.hold[k] = v;
    return v;
  }

  /** The motor that moves fastest. */
  private lead(r: Rec): number {
    let k = 0;
    for (let i = 1; i < AXES; i++) if (Math.abs(r.mean[i]!) > Math.abs(r.mean[k]!)) k = i;
    return k;
  }

  /** Give out the newest record, now that it is known what follows it. */
  private close(next: Rec | null, out: number[]): void {
    const r = this.last;
    if (!r) return;
    this.last = null;
    const lead = this.lead(r);
    const part = r.mean[lead]! / this.entry[lead]!;
    // At an end stop or on the plate the motors stop from their full speed, within a record.
    const short = !next && this.even && part > 0.02 && part < 1.05;
    // The same with the rest of the stop in a record of its own.
    const top = Math.abs(r.mean[lead]!);
    const less = this.even && next !== null && Math.abs(next.mean[lead]!) < top;
    const halts = less && top < SLOW && Math.abs(next.mean[lead]!) < top / 3;
    out.push(r.begin, short ? r.begin + (r.end - r.begin) * Math.min(1, part) : r.end);
    for (let k = 0; k < AXES; k++) {
      const from = this.entry[k]!;
      const v = short ? from : r.mean[k]!;
      const then = next?.mean[k] ?? 0;
      // A steady motor begins to slow down in the next record, not in this one.
      const end = short ? from : halts || (less && v * then > 0) ? v : join(v, then);
      out.push(from, v, end);
      this.entry[k] = halts ? 0 : end;
    }
    this.even = Math.abs(r.mean[lead]! - this.before) * (r.end - r.begin) < 2 * GRAIN;
    this.before = r.mean[lead]!;
    this.until = r.end;
    if (!next) {
      this.even = false;
      this.before = 0;
      this.entry.fill(0);
      this.hold.fill(0);
      this.owed.fill(0);
    }
  }
}

/** Speed where two records meet: between theirs, and zero where the motor turns round. */
function join(a: number, b: number): number {
  if (a * b <= 0) return 0;
  const m = (a + b) / 2;
  const top = 3 * Math.min(Math.abs(a), Math.abs(b));
  return Math.abs(m) > top ? Math.sign(m) * top : m;
}

function alike(a: Float64Array, b: Float64Array): boolean {
  let far = 0;
  let size = 0;
  for (let k = 0; k < AXES; k++) {
    far = Math.max(far, Math.abs(a[k]! - b[k]!));
    size = Math.max(size, Math.abs(a[k]!));
  }
  return far < size * 0.1;
}

/** Speed `u` (0 to 1) of the way through a piece whose mean is `v`. */
export function speedIn(v0: number, v: number, v1: number, u: number): number {
  const s = v0 * (1 - u) * (1 - 3 * u) + v1 * u * (3 * u - 2) + 6 * v * u * (1 - u);
  const lo = Math.min(v0, v, v1);
  const hi = Math.max(v0, v, v1);
  return s < lo ? lo : s > hi ? hi : s;
}
