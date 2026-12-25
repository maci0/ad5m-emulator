// Builds and runs sweep_runaway.c, and prints the ranges of the outcome.
//
// usage: sweep-runaway.ts [verify]
//
// The constants of the heat model are not measured, so the peak temperature is
// given for every set of constants that fits a stated constraint. With "verify"
// it counts false alarms of Klipper's check instead, for the stock settings and
// for check_gain_time 20 (bed 60) with heating_gain 2.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Child, start, stop } from '../lib/child.ts';
import { ROOT } from '../lib/paths.ts';
import { within } from '../lib/wait.ts';

const OUT = join(ROOT, '.scratch/sweep');
const PROGRAM = join(OUT, 'sweep');
const LIMIT_S = 300;
const COLUMNS = ['tu', 'swing', 'up', 'before', 'heating', 'hold', 'steady', 'tcr', 'rad', 'watts', 'capacity'] as const;
type Row = Record<(typeof COLUMNS)[number], number>;
type Heater = 'hotend' | 'bed';

const SHOW = {
  up: 's to 200 C / 60 C at full power',
  before: 'peak, 202 s from cold',
  heating: 'peak, 200 s from just below target',
  hold: 'peak, 4 s from target',
  steady: 'never switched off',
} as const;
const CHECKS = { hotend: ['25>220', '15>220', '25>280', '15>280'], bed: ['25>60', '15>60', '25>110', '15>110'] };
// Steady temperature at full power of a unit that reaches its rated maximum,
// 280 C and 110 C, with a little to spare.
const HEALTHY = { hotend: 300, bed: 120 };

/** The output of four runs with different seeds, side by side. */
async function sweep(heater: Heater, sets: number, ...mode: string[]): Promise<number[][]> {
  const running: Child[] = [];
  const one = async (seed: number): Promise<number[][]> => {
    const child = start([PROGRAM, heater, String(seed), String(sets), ...mode], { stdout: 'pipe' });
    running.push(child);
    const text = await new Response(child.stdout as ReadableStream<Uint8Array>).text();
    if ((await child.exited) !== 0) throw new Error(`the sweep ended with ${child.exitCode ?? child.signalCode}`);
    return text.trim().split('\n').map((line) => line.split(',').map(Number));
  };
  try {
    return (await within('the sweep', Promise.all([1, 2, 3, 4].map(one)), LIMIT_S)).flat();
  } finally {
    await Promise.all(running.map((child) => stop(child)));
  }
}

/** Halves to the even number: the results in docs/provenance.md are rounded so. */
const whole = (v: number): string => String(v % 1 === 0.5 ? 2 * Math.round(v / 2) : Math.round(v));
const ascending = (values: number[]): number[] => values.sort((a, b) => a - b);

/** Does Klipper's check stop a healthy printer while it heats up? */
async function falseAlarms(heater: Heater): Promise<void> {
  const rows = await sweep(heater, 2000, 'verify');
  const good = rows.filter(([up, steady]) => steady! >= HEALTHY[heater] && (heater === 'bed' || (up! >= 30 && up! <= 90)));
  const ups = ascending(good.map((r) => r[0]!));
  console.log(`${heater}: ${good.length} healthy sets, ${whole(ups[0]!)}..${whole(ups.at(-1)!)} s to ${heater === 'hotend' ? 200 : 60} C at full power`);
  for (let i = 0; i < 8; i++) {
    const trips = good.filter((r) => r[2 + i]! > 0).length;
    const weak = rows.filter((r) => r[2 + i]! > 0).map((r) => r[1]!);
    console.log(
      `  ${i < 4 ? 'stock  ' : 'changed'} ${CHECKS[heater][i % 4]!.padEnd(7)} C: ${trips} false alarms; ` +
        `the strongest heater it stops levels off at ${whole(Math.max(0, ...weak))} C`,
    );
  }
}

async function runs(heater: Heater): Promise<Row[]> {
  const rows = await sweep(heater, heater === 'hotend' ? 1500 : 8000);
  return rows.map((values) => {
    if (values.length !== COLUMNS.length) throw new Error(`not a row: ${values}`);
    return Object.fromEntries(COLUMNS.map((name, i) => [name, values[i]])) as Row;
  });
}

function show(title: string, rows: readonly Row[]): void {
  console.log(`  ${title}: ${rows.length} sets`);
  if (!rows.length) return;
  for (const [key, text] of Object.entries(SHOW) as [keyof typeof SHOW, string][]) {
    const v = ascending(rows.map((r) => r[key]));
    const [low, middle, high] = [0.05, 0.5, 0.95].map((p) => whole(v[Math.floor(p * (v.length - 1))]!).padStart(5));
    console.log(`    ${text.padEnd(36)} ${low} ${middle} ${high}   (all ${whole(v[0]!)}..${whole(v.at(-1)!)})`);
  }
}

const near = (r: Row, tu: number, swing: number): boolean => Math.abs(r.tu / tu - 1) <= 0.2 && Math.abs(r.swing / swing - 1) <= 0.2;

mkdirSync(OUT, { recursive: true });
const over = join(ROOT, 'qemu/overlay');
const built = Bun.spawnSync(
  ['gcc', '-std=gnu11', '-O2', '-Wall', `-I${ROOT}/tests/plant/shim`, `-I${over}/include`, `-I${over}/hw/arm/ad5m`, `${ROOT}/tests/plant/sweep_runaway.c`, '-lm', '-o', PROGRAM],
  { stderr: 'inherit', timeout: 60_000 },
);
if (built.exitCode !== 0) process.exit(1);
if (process.argv[2] === 'verify') {
  await falseAlarms('hotend');
  await falseAlarms('bed');
} else {
  console.log('5 %, 50 % and 95 % of the sets, degrees C');
  // The nozzle is rated for 280 C and the bed for 110 C.
  const hot = (await runs('hotend')).filter((r) => r.steady >= 300);
  console.log('hotend');
  show('30..50 s to 200 C (vendor claim: 35 s)', hot.filter((r) => r.up >= 30 && r.up <= 50));
  show('50..90 s to 200 C (as the plant now)', hot.filter((r) => r.up > 50 && r.up <= 90));
  show('stock PID oscillation, within 20 %', hot.filter((r) => near(r, 20.7, 19.4)));
  show('30..90 s, element resistance rising 0.2..0.4 %/K', hot.filter((r) => r.up >= 30 && r.up <= 90 && r.tcr >= 0.002));
  const bed = (await runs('bed')).filter((r) => r.steady >= 115);
  console.log('bed');
  show('all', bed);
  show('stock PID oscillation, within 20 %', bed.filter((r) => near(r, 13.2, 11.9)));
}
