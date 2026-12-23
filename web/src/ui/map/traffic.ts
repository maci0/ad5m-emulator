// Rates from the counters a backend reports. Everything is per second of the
// machine's own time and averages over the time between two reports; nothing is
// filled in when a backend reports nothing.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MmioEvent, UartEvent } from '../../twin/backend';

/** A report older than this, in machine seconds, no longer describes the present. */
const STALE_S = 2.5;

export class CountRates {
  readonly reads: Float64Array;
  readonly writes: Float64Array;
  /** False until two reports in a row give a rate; the arrays are 0 then. */
  known = false;
  private last: Uint32Array | null = null;
  /** Machine time of the last report, and of the last call. */
  private lastT = 0;
  private calledT = 0;
  private primed = false;
  private stale = false;

  constructor(private readonly regions: number) {
    this.reads = new Float64Array(regions);
    this.writes = new Float64Array(regions);
  }

  /**
   * `counts` are running totals (reads, writes per region); `t` is machine time
   * in seconds. True when `known` or a rate may have changed.
   */
  update(counts: Uint32Array | null, t: number): boolean {
    if (!counts) return false;
    const n = this.regions * 2;
    const last = this.last;
    const step = t - this.calledT;
    this.calledT = t;
    // The first look, or the clock jumped.
    if (!last || step < 0 || step > STALE_S) {
      this.reads.fill(0);
      this.writes.fill(0);
      this.last = counts.slice(0, n);
      this.lastT = t;
      this.known = this.primed = this.stale = false;
      return true;
    }
    let changed = false;
    for (let i = 0; i < n && !changed; i++) changed = counts[i] !== last[i];
    const dt = t - this.lastT;
    if (!changed) {
      if (dt <= STALE_S || this.stale) return false;
      this.reads.fill(0);
      this.writes.fill(0);
      this.known = this.stale = true;
      return true;
    }
    this.stale = false;
    // A recording reports once per second, so the first look lies somewhere between two reports.
    if (!this.primed) {
      this.primed = true;
      last.set(counts.subarray(0, n));
      this.lastT = t;
      return false;
    }
    // A live backend counts all the time; average over a tenth of a second.
    if (dt < 0.1) return false;
    for (let i = 0; i < this.regions; i++) {
      // The counters are 32 bits wide and wrap.
      this.reads[i] = ((counts[i * 2]! - last[i * 2]!) >>> 0) / dt;
      this.writes[i] = ((counts[i * 2 + 1]! - last[i * 2 + 1]!) >>> 0) / dt;
    }
    this.known = true;
    last.set(counts.subarray(0, n));
    this.lastT = t;
    return true;
  }
}

/** Bytes per second by UART port and direction, over the last second. */
export class UartRates {
  private readonly bins = new Map<string, number[]>();
  /** Length of each closed bin; at a high speed one frame can be longer than a fifth. */
  private spans: number[] = [];
  private since: number | null = null;

  add(events: readonly UartEvent[]): void {
    for (const e of events) {
      const k = `${e.port}:${e.dir}`;
      const b = this.bins.get(k) ?? [0, 0, 0, 0, 0];
      b[0]!++;
      this.bins.set(k, b);
    }
  }

  /** Close the current fifth of a second when it is over; `t` is machine time. */
  tick(t: number): void {
    const dt = this.since === null ? -1 : t - this.since;
    // The clock was set back, or this is the first look at it.
    if (dt < 0) {
      this.bins.clear();
      this.spans = [];
    } else if (dt < 0.199) return;
    else this.spans = [dt, ...this.spans].slice(0, 5);
    this.since = t;
    for (const b of this.bins.values()) {
      b.unshift(0);
      b.length = 6;
    }
  }

  /** False until a whole second was counted. */
  get known(): boolean {
    return this.spans.reduce((s, v) => s + v, 0) >= 0.95;
  }

  /** `dir` 0 is from the T113, 1 to it. */
  rate(port: number, dir: 0 | 1): number {
    const b = this.bins.get(`${port}:${dir}`);
    if (!b) return 0;
    const seconds = this.spans.reduce((s, v) => s + v, 0);
    return b.slice(1, 6).reduce((s, v) => s + (v ?? 0), 0) / Math.max(1, seconds);
  }
}

export interface Seen {
  value: number;
  isWrite: boolean;
  /** Page time of the access, ms. */
  at: number;
}

/** The last access seen at each address, by core. */
export class LastSeen {
  private readonly map = new Map<number, Seen>();
  any = false;

  add(events: readonly MmioEvent[], now: number): void {
    for (const e of events) {
      this.any = true;
      this.map.set(e.core * 2 ** 32 + e.addr, { value: e.value >>> 0, isWrite: e.isWrite, at: now });
    }
    // Memory accesses can touch any address; registers fit many times over.
    if (this.map.size > 20000) this.map.clear();
  }

  get(core: number, addr: number): Seen | undefined {
    return this.map.get(core * 2 ** 32 + addr);
  }
}

/** Dots per second for a rate: logarithmic, because rates span five decades. */
export function dotsPerSecond(rate: number): number {
  return rate > 0 ? 0.35 * Math.log2(1 + rate) : 0;
}

/** 0 to 1 for a bar, logarithmic up to a million per second. */
export function level(rate: number): number {
  return rate > 0 ? Math.min(1, Math.log10(1 + rate) / 6) : 0;
}

/** Stands for a rate that is not known yet. */
export const UNKNOWN = '…';

export function fmtRate(r: number): string {
  if (r <= 0) return '0';
  if (r < 10) return r.toFixed(1);
  if (r < 1000) return r.toFixed(0);
  if (r < 1e6) return `${(r / 1e3).toFixed(r < 1e4 ? 1 : 0)}k`;
  return `${(r / 1e6).toFixed(1)}M`;
}
