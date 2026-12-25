// Thermistor faults while a heater is on, under the stock Klipper config.
//
// Run through klippy.sh ("safety" runs all). Each case writes SAFETY_OUT/NAME.csv
// with one row per half second of virtual time and prints the time from the
// fault, or from the heater being switched on when the fault was there before,
// to the shutdown. Run directly, this file lists the cases.
//
// The "tuned" group repeats them with the settings of tuned(), and heats sound
// printers with the slow and fast ends of the heat constants.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ad5mFault } from '../../web/src/twin/layout.gen.ts';
import { given } from '../lib/paths.ts';
import { type Boards, number } from './rig.ts';

const HEATERS = {
  hotend: { name: 'extruder', set: 'M104', target: 220, reached: 'temp_hotend', duty: 'duty_hotend', fault: 'HOTEND' },
  bed: { name: 'heater_bed', set: 'M140', target: 60, reached: 'temp_bed', duty: 'duty_bed', fault: 'BED' },
} as const;
type Heater = keyof typeof HEATERS;
type Kind = 'open' | 'loose' | 'loose5';
type When = 'before' | 'hold' | 'heating';
type Case = (r: Boards) => Promise<void>;

const BOTH = ['hotend', 'bed'] as const;
const STEP_S = 0.5;
const AFTER_S = 15;
// verify_heater allows check_gain_time = 200 s without a gain of 10 C.
const LIMIT_S: Record<When, number> = { before: 215, hold: 30, heating: 215 };
const NOT_HEATING = 'not heating at expected rate';
const OUT_OF_RANGE = 'ADC out of range';

async function setFault(r: Boards, heater: Heater, kind: Kind): Promise<void> {
  if (kind === 'loose5') await r.set(`${heater}-sensor-loose`, 5);
  else await r.twin.command('FAULT', [Ad5mFault[`AD5M_FAULT_THERM_${HEATERS[heater].fault}_${kind === 'open' ? 'OPEN' : 'LOOSE'}`], 1]);
}

const firstLine = (text: unknown): string => String(text).split('\n')[0]!;

/** The shutdown must come `least` to `most` seconds after the fault. */
const fails = (heater: Heater, kind: Kind, when: When, least: number, most: number, reason = NOT_HEATING, prefix = ''): Case => async (r) => {
  const { name, set, target, reached, duty } = HEATERS[heater];
  const title = `${prefix}${heater}-${kind}-${when}`;
  const rows: { t: number; klipper_c: number; klipper_target: number; klipper_pwm: number; pin_duty: number; plant_c: number }[] = [];
  const sample = async (): Promise<(typeof rows)[number]> => {
    const k = await r.query(name);
    const s = await r.twin.state();
    const row = { t: s.vtime_ns / 1e9, klipper_c: number(k.temperature), klipper_target: number(k.target), klipper_pwm: number(k.power), pin_duty: s[duty], plant_c: s[reached] };
    rows.push(row);
    return row;
  };

  if (when === 'before') {
    await setFault(r, heater, kind);
    await r.sleep(3);
    await r.gcode(`${set} S${target}`);
  } else {
    await r.gcode(`${set} S${target}`);
    const goal = when === 'hold' ? target - 1 : (target + 25) / 2;
    while ((await sample()).klipper_c < goal) await r.sleep(STEP_S);
    if (when === 'hold') {
      const end = r.now() + 20;
      while ((await sample()).t < end) await r.sleep(STEP_S);
    }
    await setFault(r, heater, kind);
  }
  const start = r.now();

  let why = '';
  let stop: number | undefined;
  for (;;) {
    const { t } = await sample();
    if (stop === undefined) {
      const info = await r.call('info');
      if (info.state === 'shutdown') {
        why = firstLine(info.state_message);
        stop = t;
      }
    }
    if (t > (stop === undefined ? start + most : stop + AFTER_S)) break;
    await r.sleep(STEP_S);
  }

  const out = given('SAFETY_OUT');
  mkdirSync(out, { recursive: true });
  const table = [['since_fault', ...Object.keys(rows[0]!)], ...rows.map((row) => [row.t - start, ...Object.values(row)].map((v) => Number(v.toFixed(3))))];
  writeFileSync(join(out, `${title}.csv`), table.map((line) => `${line}\n`).join(''));

  const after = rows.filter((x) => start <= x.t && x.t <= (stop ?? Infinity));
  const peak = rows.reduce((a, b) => (b.plant_c > a.plant_c ? b : a));
  const pwm = after.map((x) => x.klipper_pwm);
  const last = after.at(-1)!;
  console.log(
    `  ${title}: ${stop === undefined ? `NO shutdown in ${most} s` : `shutdown after ${(stop - start).toFixed(1)} s (${why})`}; ` +
      `pwm mean ${(pwm.reduce((a, b) => a + b) / pwm.length).toFixed(2)} max ${Math.max(...pwm).toFixed(2)}; klipper read ${last.klipper_c} C; ` +
      `plant ${after[0]!.plant_c.toFixed(0)} C, at the end ${last.plant_c.toFixed(0)} C, peak ${peak.plant_c.toFixed(0)} C at ${(peak.t - start).toFixed(0)} s`,
  );
  assert(stop !== undefined && least <= stop - start && stop - start <= most);
  assert(why.includes(reason));
  assert(why.includes(name) || reason === OUT_OF_RANGE);
};

/**
 * The stock config with Klipper's default limits for a failed heater.
 *
 * printer.cfg has the extruder, printer.base.cfg the bed.
 */
export function tuned(config: string): string {
  const gainTime = config.includes('[verify_heater extruder]') ? 20 : 60;
  const changes: [RegExp, string][] = [
    [/^check_gain_time:.*$/gm, `check_gain_time: ${gainTime}`],
    [/^heating_gain:.*$/gm, 'heating_gain: 2'],
    [/^min_temp: -100$/gm, 'min_temp: 0'],
  ];
  for (const [line, value] of changes) {
    assert.equal(config.match(line)?.length, 1, String(line));
    config = config.replace(line, value);
  }
  return config;
}

/** min_temp 0 sees an open sensor even with the heater off. */
const idle = (heater: Heater): Case => async (r) => {
  await r.sleep(3);
  assert.equal((await r.call('info')).state, 'ready');
  await setFault(r, heater, 'open');
  const start = r.now();
  let info = await r.call('info');
  while (info.state === 'ready') {
    assert(r.now() < start + 20);
    await r.sleep(0.2);
    info = await r.call('info');
  }
  console.log(`  tuned-${heater}-open-idle: shutdown after ${(r.now() - start).toFixed(1)} s (${firstLine(info.state_message)})`);
  assert(String(info.state_message).includes(OUT_OF_RANGE));
};

// Percent of heater power and heat capacity for the slow and the fast end:
// hotend 91 and 30 s to 200 C at full power, bed 341 and 50 s to 60 C.
const ENDS = { hotend: { slow: [70, 100], fast: [100, 52] }, bed: { slow: [50, 100], fast: [120, 40] } } as const;
type End = 'slow' | 'fast';

/**
 * Heats a sound printer from a room of that temperature.
 *
 * The slow bed gains less than 2 C a minute above 98 C in a room of 15 C, so
 * the check must stop it. The stock limits do that from a target of 95 C on.
 */
const healthy = (heater: Heater, end: End, room: number, goal: number): Case => async (r) => {
  const tooSlow = heater === 'bed' && end === 'slow' && room === 15;
  const { name, set, reached } = HEATERS[heater];
  const [power, mass] = ENDS[heater][end];
  await r.set('room-temperature', room);
  await r.set(`${heater}-power`, power);
  await r.set(`${heater}-mass`, mass);
  await r.sleep(5);
  const cold = number((await r.query(name)).temperature);
  assert(Math.abs(cold - room) < 1.5, String(cold));
  // The stock idle_timeout of 600 s would turn a slow bed off on its way.
  await r.gcode('SET_IDLE_TIMEOUT TIMEOUT=9000');
  await r.gcode(`${set} S${goal}`);
  const start = r.now();
  let [arrived, at] = [0, 0];
  while (!arrived || at < arrived + 60) {
    await r.sleep(1);
    at = r.now() - start;
    const info = await r.call('info');
    if (tooSlow && info.state === 'shutdown') {
      console.log(`  ${heater} ${end}, room ${room} C: stopped after ${at.toFixed(0)} s at ${(await r.twin.state())[reached].toFixed(1)} C, as it must be`);
      assert(String(info.state_message).includes('heater_bed not heating'));
      return;
    }
    assert.equal(info.state, 'ready', `after ${at.toFixed(0)} s: ${firstLine(info.state_message)}`);
    const k = await r.query(name);
    assert.equal(k.target, goal, `heater off after ${at.toFixed(0)} s`);
    if (!arrived && number(k.temperature) >= goal - 1) arrived = at;
    assert(at < 2500);
  }
  assert(!tooSlow);
  console.log(`  ${heater} ${end}, room ${room} C: ${goal} C after ${arrived.toFixed(0)} s, no shutdown; plant ${(await r.twin.state())[reached].toFixed(1)} C`);
};

export const CASES: Record<string, Case> = {};
for (const kind of ['open', 'loose'] as const)
  for (const heater of BOTH) for (const when of ['before', 'hold', 'heating'] as const) CASES[`${heater}-${kind}-${when}`] = fails(heater, kind, when, 0, LIMIT_S[when]);
// A loose sensor near the hot block: ten degrees of warming within 200 s count
// as progress and start the 200 s again, so 200 s is not an upper bound.
CASES['hotend-loose5-before'] = fails('hotend', 'loose5', 'before', 215, 500);

export const TUNED: Record<string, Case> = {};
/** Seconds without enough gain until the check stops the heater, with a margin. */
const GAIN_S = { hotend: 1.6 * 20, bed: 1.6 * 60 };
for (const kind of ['open', 'loose'] as const)
  for (const when of ['hold', 'heating'] as const)
    for (const heater of BOTH) {
      const most = when === 'hold' || kind === 'open' ? 30 : GAIN_S[heater];
      TUNED[`tuned-${heater}-${kind}-${when}`] = fails(heater, kind, when, 0, most, kind === 'open' ? OUT_OF_RANGE : NOT_HEATING, 'tuned-');
    }
for (const heater of BOTH) TUNED[`tuned-${heater}-loose-before`] = fails(heater, 'loose', 'before', 0, GAIN_S[heater], NOT_HEATING, 'tuned-');
TUNED['tuned-hotend-loose5-before'] = fails('hotend', 'loose5', 'before', 0, 500, NOT_HEATING, 'tuned-');
for (const heater of BOTH) TUNED[`tuned-${heater}-open-idle`] = idle(heater);
for (const [heater, goal] of [['hotend', 280], ['bed', 110]] as const)
  for (const end of ['slow', 'fast'] as const) for (const room of [15, 25]) TUNED[`tuned-${heater}-${end}-${room}`] = healthy(heater, end, room, goal);

if (import.meta.main) console.log(Object.keys(process.argv[2] === 'tuned' ? TUNED : CASES).join('\n'));
