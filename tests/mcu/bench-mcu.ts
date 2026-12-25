// Idle skip of the N32G455: edge comparison and speed.
//
// Usage: bun tests/mcu/bench-mcu.ts edges|speed|mixed [options] [CASE ...]
//   -j N          edge runs in parallel, default 3
//   -s SECONDS    for each row of speed, default 3
//   --skip LIST   for mixed: on, off or on,off; default on
//   --cores LIST  for mixed: busy A7 cores, default 0,1,2
//   --icount ARGS more -icount options, e.g. align=on
// Cases of edges: stepper, pwm, both_mcus; of mixed: idle, print, full.
//
// edges  Runs the same schedule with the skip off, off again and on, and
//        compares every logged edge. Off against off is the noise floor:
//        serial bytes arrive at host-dependent virtual times.
// speed  Guest insns executed per virtual second and virtual against wall
//        time, idle and with X, Y (16,000 steps/s each), Z (400) and E (4,500).
// mixed  The same next to busy Cortex-A7 cores, and how late steps come.
//
// Under icount one insn is 8 ns, so insns = virtual ns / 8, less those the SoC
// reports in "idle-skipped-insns".
// SPDX-License-Identifier: GPL-2.0-or-later

import { loadavg } from 'node:os';
import { numberFrom, parse, run, UsageError } from '../../tools/image/args.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { now } from '../lib/wait.ts';
import { outputConfig, stepperConfig } from './firmware.ts';
import { both, check, CLOCK_HZ, cpuSeconds, eboardBoot, IDLE_SKIP, type Link, type Machine, mainboard, pin, pool, qmpAt } from './machine.ts';

const INSN_NS = 8;
const PINS = 112; // of one controller in the pin log
const EDGE_CASES = ['stepper', 'pwm', 'both_mcus'];
const LOADS = ['idle', 'print', 'full'];

interface Axis { oid: number; step: string; dir: string; interval: number }
const axis = (oid: number, step: string, dir: string, interval: number): Axis => ({ oid, step, dir, interval });
const XYZ = [axis(0, 'C1', 'C0', 9000), axis(1, 'A3', 'A2', 9000), axis(2, 'C4', 'A7', 360_000)];
/** X and Y at 48,000 steps/s, 600 mm/s. */
const FULL = XYZ.map((a) => (a.oid < 2 ? { ...a, interval: 3000 } : a));
const E = [axis(0, 'B14', 'B15', 32_000)];

interface Edge { pin: string; ns: number; levels: string }

const table = (cells: readonly (string | number)[]): string => `| ${cells.join(' | ')} |`;

/** `work` with a machine in a directory of its own. */
async function using<T>(open: (dir: string) => Promise<Machine>, work: (m: Machine) => Promise<T>): Promise<T> {
  const dir = temporary('bench');
  try {
    const m = await open(dir);
    try {
      return await work(m);
    } finally {
      await m.close();
    }
  } finally {
    discard(dir);
  }
}

/** Speaks to one controller of the machine from here on. */
function turnTo(m: Machine, link: Link): void {
  m.link = link;
  m.inbox = [];
}

/** The links of all controllers, identified: the mainboard, then the eboard. */
async function links(m: Machine): Promise<Link[]> {
  const main = m.link;
  const eboard: Link = { port: 7, unread: Buffer.alloc(0), seq: 0 };
  const all = m.ports.length === 1 ? [main] : [main, eboard];
  if (all.length > 1) {
    turnTo(m, eboard);
    await eboardBoot(m);
    await m.identify();
    turnTo(m, main);
  }
  await m.identify();
  return all;
}

const seconds = async (m: Machine): Promise<number> => (await m.uptime()) / CLOCK_HZ;

async function until(m: Machine, uptime: number): Promise<void> {
  while ((await seconds(m)) < uptime) await Bun.sleep(50);
}

/** Queues steps on all axes from the clock `start` on, for so many seconds. */
async function steppers(m: Machine, axes: readonly Axis[], start: number, lasting: number): Promise<void> {
  await m.configure(axes.length, ...axes.map((a) => stepperConfig(a.oid, a.step, a.dir)));
  for (const { oid, interval } of axes) {
    await m.send('reset_step_clock', { oid, clock: start >>> 0 });
    await m.send('set_next_step_dir', { oid, dir: 1 });
    await m.send('queue_step', { oid, interval, count: Math.min(Math.floor((lasting * CLOCK_HZ) / interval), 65535), add: 0 });
  }
}

async function dutyCycles(m: Machine, start: number): Promise<void> {
  const cycle = CLOCK_HZ / 1000;
  const hardware = { oid: 0, pin: pin('C9'), cycle_ticks: cycle, value: 51, default_value: 0, max_duration: 0 };
  await m.configure(2, ['config_pwm_out', hardware], outputConfig(1, 'C14'));
  await m.send('set_digital_out_pwm_cycle', { oid: 1, cycle_ticks: cycle });
  const at = (i: number): number => (start + (i * CLOCK_HZ) / 20) >>> 0;
  for (let i = 0; i < 8; i++) {
    await m.send('queue_pwm_out', { oid: 0, clock: at(i), value: 30 * i });
    await m.send('queue_digital_out', { oid: 1, clock: at(i), on_ticks: Math.floor((cycle * (i + 1)) / 10) });
  }
  await m.send('queue_digital_out', { oid: 1, clock: at(8), on_ticks: 0 });
}

/** The edges of each controller, with times since its schedule began. */
function edges(name: string, skip: boolean): Promise<Edge[][]> {
  const open = name === 'both_mcus' ? both : mainboard;
  return using((dir) => open(dir, skip ? IDLE_SKIP : []), async (m) => {
    m.deadline = now() + 110;
    const starts: number[] = [];
    for (const [i, link] of (await links(m)).entries()) {
      turnTo(m, link);
      // Whole seconds keep the phase of every periodic timer.
      const start = Math.floor((await seconds(m)) + 1.4);
      if (i) await steppers(m, E, start * CLOCK_HZ, 0.5);
      else if (name === 'pwm') await dutyCycles(m, start * CLOCK_HZ);
      else await steppers(m, XYZ, start * CLOCK_HZ, 0.5);
      await until(m, start + 0.6);
      starts.push(start);
    }
    const log = m.log();
    return starts.map((start, i) => log.filter((e) => Math.floor(e.pin / PINS) === i)
      .map((e) => ({ pin: `${e.kind} ${e.pin % PINS}`, ns: e.ns - start * 1e9, levels: e.values.join(' ') })));
  });
}

/** The edges of the schedule by pin; those before it follow the host's commands. */
function byPin(all: readonly Edge[]): Map<string, Edge[]> {
  const last = all.at(-1)?.ns ?? 0;
  const out = new Map<string, Edge[]>();
  for (const edge of all) {
    if (edge.ns <= last - 6e8) continue;
    const pin = out.get(edge.pin);
    if (pin) pin.push(edge);
    else out.set(edge.pin, [edge]);
  }
  return out;
}

/** Edge count and largest time difference in ns, after alignment. */
function compare(a: readonly Edge[], b: readonly Edge[]): { count: number; worst: number } {
  const [first, second] = [byPin(a), byPin(b)];
  const alone = [...first.keys(), ...second.keys()].filter((key) => !first.has(key) || !second.has(key));
  check(!alone.length, `pins differ: ${alone}`);
  const diffs: number[] = [];
  for (const [key, want] of first) {
    const got = second.get(key)!;
    check(want.length === got.length, `${key}: ${want.length} against ${got.length} edges`);
    check(want.every((e, i) => e.levels === got[i]!.levels), `${key}: levels differ`);
    diffs.push(...want.map((e, i) => got[i]!.ns - e.ns));
  }
  check(diffs.length, 'no edges');
  // The virtual time at which a controller leaves reset depends on the host.
  // That moves all edges of a run alike.
  const shift = [...diffs].sort((x, y) => x - y)[(diffs.length - 1) >> 1]!;
  return { count: diffs.length, worst: diffs.reduce((most, d) => Math.max(most, Math.abs(d - shift)), 0) };
}

async function runEdges(names: readonly string[], jobs: number): Promise<void> {
  const todo = names.flatMap((name) => [false, false, true].map((skip) => ({ name, skip })));
  const results = await pool(jobs, todo, ({ name, skip }) => edges(name, skip));
  console.log('| Case | MCU | Edges | off/off, max ns | off/on, max ns |\n|---|---|---|---|---|');
  names.forEach((name, i) => {
    const [off, again, on] = results.slice(3 * i, 3 * i + 3) as [Edge[][], Edge[][], Edge[][]];
    off.forEach((board, k) => {
      const floor = compare(board, again[k]!);
      console.log(table([name, k ? 'eboard' : 'mainboard', floor.count, floor.worst, compare(board, on[k]!).worst]));
    });
  });
}

/** One row: guest insns and pace with one or both controllers. */
function speed(two: boolean, skip: boolean, move: boolean, lasting: number): Promise<string> {
  const open = two ? both : mainboard;
  return using((dir) => open(dir, [...(skip ? IDLE_SKIP : []), ...qmpAt(dir)], { log: false }), async (m) => {
    const all = await links(m);
    if (move) {
      for (const [i, axes] of [XYZ, E].slice(0, all.length).entries()) {
        turnTo(m, all[i]!);
        await steppers(m, axes, Math.floor(((await seconds(m)) + 0.3) * CLOCK_HZ), 100);
      }
    }
    turnTo(m, all[0]!);
    const sample = async () => {
      let skipped = 0;
      if (skip) for (const soc of two ? ['mainboard', 'eboard'] : ['soc']) skipped += await m.counter('idle-skipped-insns', soc);
      return { wall: now(), virtual: await seconds(m), cpu: cpuSeconds(m.proc.pid), skipped };
    };
    await Bun.sleep(move ? 500 : 0);
    const a = await sample();
    // A queued move of X lasts 4 s of virtual time.
    while (now() - a.wall < lasting) {
      await Bun.sleep(200);
      if ((await seconds(m)) - a.virtual > 2.5) break;
    }
    const b = await sample();
    const virtual = b.virtual - a.virtual;
    const insns = ((virtual * 1e9) / INSN_NS - (b.skipped - a.skipped)) / virtual / 1e6;
    return table([
      two ? 2 : 1, skip ? 'on' : 'off', move ? (two ? 'X, Y, Z, E' : 'X, Y, Z') : 'idle', insns.toFixed(1),
      (virtual / (b.wall - a.wall)).toFixed(2), (virtual / (b.cpu - a.cpu)).toFixed(2), loadavg()[0]!.toFixed(0),
    ]);
  });
}

async function runSpeed(lasting: number): Promise<void> {
  console.log('| MCUs | Skip | Load | M insns / virtual s | Virtual / wall | Virtual / host CPU s | Host load |\n|---|---|---|---|---|---|---|');
  for (const two of [false, true]) for (const move of [false, true]) for (const skip of [false, true]) console.log(await speed(two, skip, move, lasting));
}

/** Median, 99 % and most of how late each step comes in us, less the least late. */
function lateness(m: Machine, board: number, axes: readonly Axis[], start: number): string {
  const log = m.log();
  const late = axes.flatMap(({ step, interval }) => log
    .filter((e) => e.kind === 'out' && e.pin === board * PINS + pin(step) && e.values.length === 1 && e.values[0] === 1)
    .map((e, i) => e.ns - (start + (i + 1) * interval) / (CLOCK_HZ / 1e9))).sort((a, b) => a - b);
  check(late.length, 'no steps');
  return [late[late.length >> 1]!, late[Math.floor((late.length * 99) / 100)]!, late.at(-1)!].map((ns) => ((ns - late[0]!) / 1e3).toFixed(2)).join(' / ');
}

function mixed(busy: number, skip: boolean, load: string, icount: readonly string[]): Promise<string> {
  const xyz = load === 'full' ? FULL : XYZ;
  return using((dir) => both(dir, [...(skip ? IDLE_SKIP : []), ...icount, ...qmpAt(dir)], { busy }), async (m) => {
    m.deadline = now() + 110;
    const all = await links(m);
    const starts = [0, 0];
    if (load !== 'idle') {
      for (const [i, axes] of [xyz, E].entries()) {
        turnTo(m, all[i]!);
        starts[i] = Math.floor(((await seconds(m)) + 0.3) * CLOCK_HZ);
        await steppers(m, axes, starts[i]!, 100);
      }
    }
    turnTo(m, all[0]!);
    const sample = async () => {
      const insns: number[] = [];
      for (let i = 0; i < busy; i++) insns.push(await m.counter('icount-total', `busy[${i}]`));
      for (const soc of ['mainboard', 'eboard']) insns.push((await m.counter('icount-total', `${soc}/armv7m/cpu`)) - (await m.counter('idle-skipped-insns', soc)));
      return { wall: now(), virtual: await seconds(m), insns };
    };
    await until(m, starts[0]! / CLOCK_HZ + 0.1);
    const a = await sample();
    await until(m, a.virtual + 1);
    const b = await sample();
    // The log is whole only when QEMU has ended.
    await m.close();
    const virtual = b.virtual - a.virtual;
    const rates = b.insns.map((n, i) => ((n - a.insns[i]!) / virtual / 1e6).toFixed(1));
    const late = load === 'idle' ? ['-', '-'] : [xyz, E].map((axes, i) => lateness(m, i, axes, starts[i]!));
    return table([busy, skip ? 'on' : 'off', load, rates.slice(0, busy).join(' + ') || '-', ...rates.slice(busy), ...late, (virtual / (b.wall - a.wall)).toFixed(2)]);
  });
}

await run('usage: bun tests/mcu/bench-mcu.ts edges|speed|mixed [-j N] [-s SECONDS] [--skip on,off] [--cores 0,1,2] [--icount ARGS] [CASE ...]', async (args) => {
  const { values, positionals: [what, ...cases] } = parse({
    args, allowPositionals: true,
    options: {
      j: { type: 'string', short: 'j', default: '3' }, s: { type: 'string', short: 's', default: '3' },
      skip: { type: 'string', default: 'on' }, cores: { type: 'string', default: '0,1,2' }, icount: { type: 'string' },
    },
  });
  const jobs = numberFrom(values.j);
  const only = (known: readonly string[]): void => {
    const unknown = cases.filter((name) => !known.includes(name));
    if (unknown.length) throw new UsageError(`unknown case: ${unknown.join(', ')}`);
  };
  switch (what) {
    case 'edges':
      only(EDGE_CASES);
      await runEdges(cases.length ? cases : EDGE_CASES, jobs);
      return 0;
    case 'speed':
      await runSpeed(numberFrom(values.s));
      return 0;
    case 'mixed': {
      only(LOADS);
      const skips = values.skip.split(',').map((s) => s === 'on');
      const loads = cases.length ? cases : ['idle', 'print'];
      const todo = values.cores.split(',').map(numberFrom).flatMap((busy) => skips.flatMap((skip) => loads.map((load) => ({ busy, skip, load }))));
      console.log('M insns per virtual second; step lateness in us (median / 99 % / max)\n');
      console.log('| A7 | Skip | MCUs | A7 cores | Mainboard | Eboard | Mainboard late | Eboard late | Virtual / wall |\n|---|---|---|---|---|---|---|---|---|');
      const icount = values.icount ? ['-icount', values.icount] : [];
      for (const row of await pool(jobs, todo, ({ busy, skip, load }) => mixed(busy, skip, load, icount))) console.log(row);
      return 0;
    }
    default:
      throw new UsageError('edges, speed or mixed?');
  }
});
