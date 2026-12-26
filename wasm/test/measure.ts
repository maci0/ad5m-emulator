// One measured run of a build, for cost.ts, ab.ts and profile.ts: host cost of
// a span of virtual time from a saved machine, or from power on.
// SPDX-License-Identifier: GPL-2.0-or-later
import { loadavg } from 'node:os';
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { busiest, threadTimes, wholeCost } from '../bench/common';
import { type Report, runVm } from './run';

/** Start of the guest's clock: the same in each run, so that all of them do the same work. */
const START = Date.UTC(2026, 11, 23, 12);
const root = new URL('../..', import.meta.url).pathname;

export interface MeasureOptions {
  /** Directory of the build, from the root of the repository. */
  build: string;
  disk: string;
  /** Saved machine, or null for a start from power on. */
  state: string | null;
  /** Virtual seconds before and during the measurement. */
  warm: number;
  span: number;
  /** Virtual seconds after the first report at which wall and CPU time are noted too. */
  marks?: readonly number[];
  icount?: string;
  /** Default: START. */
  startTime?: number;
  args?: string[];
  limitMs: number;
  onBrowser?: (pid: number) => void;
  /** At the first report of the span, with the thread that runs all guest CPUs. */
  onStart?: (tid: string) => void;
}

export interface Mark { virtualS: number; wallS: number; cpuS: number }

export interface Cost {
  /** Virtual time at the first report of the span, and its length. */
  fromS: number;
  virtualS: number;
  wallS: number;
  /** CPU time of the thread that runs all guest CPUs. */
  cpuS: number;
  /** CPU time of the whole browser, compiler threads included. */
  browserS: number;
  /** Resident memory of the largest process of the browser at the end, bytes. */
  rss: number;
  /** The arguments of QEMU at power on. */
  args: readonly string[];
  instructions: number;
  filamentFrom: number;
  filamentMm: number;
  z: number;
  /** Host load at the start. */
  load: number;
  marks: Mark[];
}

/** Throws with the log of the run if it does not get to the end of the span. */
export async function measure(o: MeasureOptions): Promise<Cost> {
  let browser = 0;
  let first = -1;
  let from: { r: Report; v: number; insns: number; threads: Map<string, number>; tid: string; all: number } | null = null;
  let cost: Cost | null = null;
  let log = '';
  /** Threads at the first report: loading a state keeps another thread busy before that. */
  let early = new Map<string, number>();
  const load = loadavg()[0] ?? 0;
  const marks: Mark[] = [];
  const wanted = [...(o.marks ?? [])];
  await runVm({
    build: o.build,
    args: o.args ?? [],
    printer: { icount: o.icount ?? DEFAULT_ICOUNT },
    files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` },
    disk: o.disk,
    startTime: o.startTime ?? START,
    ...(o.state === null ? { turbo: true } : { state: o.state }),
    limitMs: o.limitMs,
    onBrowser: (pid) => { browser = pid; o.onBrowser?.(pid); },
    onReport(r) {
      log += r.log;
      if (r.phase === 'error') return 'stop';
      if (r.phase !== 'running' || !r.clocks) return undefined;
      const v = r.clocks.vtimeS;
      if (first < 0) {
        first = v;
        early = threadTimes(browser);
      }
      if (v - first < o.warm) return undefined;
      const threads = threadTimes(browser);
      const { cpu: all, rss } = wholeCost(browser);
      if (!from) {
        const { tid } = busiest(early, threads);
        from = { r, v, insns: r.clocks.instructions, threads, tid, all };
        o.onStart?.(tid);
        return undefined;
      }
      const { tid, cpu } = busiest(from.threads, threads);
      const wallS = (r.t - from.r.t) / 1000;
      while (wanted.length > 0 && v - first >= wanted[0]!) marks.push({ virtualS: wanted.shift()!, wallS, cpuS: cpu });
      if (v - from.v < o.span) return undefined;
      if (o.warm > 0 && tid !== from.tid) {
        log += `thread ${from.tid} was the busiest one in the warm time, but ${tid} in the span\n`;
        return 'stop';
      }
      const filamentFrom = from.r.snapshot?.filament ?? 0;
      cost = {
        fromS: from.v, virtualS: v - from.v, wallS, cpuS: cpu, browserS: all - from.all, rss, args: r.args,
        instructions: r.clocks.instructions - from.insns, filamentFrom, filamentMm: (r.snapshot?.filament ?? 0) - filamentFrom,
        z: r.snapshot?.z ?? 0, load, marks,
      };
      return 'stop';
    },
  });
  if (!cost) throw new Error(`${o.build}: no end of the span\n${log.slice(-1500)}`);
  return cost;
}
