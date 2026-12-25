// What Klipper does with the plant, and what the plant must show.
// MOTION homes: see guest-motion.ts, which runs it. GX: a sliced file.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { given } from '../lib/paths.ts';
import type { Deposit } from '../lib/twin.ts';
import { TimeoutError } from '../lib/wait.ts';
import { Ad5mDepFlag, Ad5mFault, Ad5mFeature, Ad5mInput } from '../../web/src/twin/layout.gen.ts';
import { type Boards, number, type Rig } from './rig.ts';

type Point = readonly [number, number, number];

const largest = (values: readonly number[]): number => Math.max(...values.map(Math.abs));
/** What Klipper printed last of this kind. */
const lastLine = (r: Rig, kind: RegExp): string | undefined => r.output.filter((line) => kind.test(line)).at(-1);
const numbers = (text: string | undefined): number[] => (text?.match(/-?\d+\.\d+/g) ?? []).map(Number);

async function home(r: Rig): Promise<void> {
  const first = await r.pos();
  assert(largest(first.map((v, i) => v - [110, 110, 220][i]!)) > 1);
  await r.gcode('G28', 60);
  const homed = await r.query('toolhead');
  assert.equal(homed.homed_axes, 'xyz');
  assert(Array.isArray(homed.position));
  const [x, y, z] = homed.position.map(number) as [number, number, number];
  console.log(`  G28 from ${first.map((v) => v.toFixed(1))}: klipper ${[x, y, z].map((v) => v.toFixed(3))}, plant ${(await r.pos()).map((v) => v.toFixed(4))}`);
  await r.at([x, y, z], 0.05);
  for (const p of [[0, 0, 200], [-100, 60, 190], [100, -60, 180]] as Point[]) {
    await r.gcode(`G90\nG1 X${p[0]} Y${p[1]} Z${p[2]} F18000`);
    console.log(`  move to ${p}: error ${(await r.at(p, 0.05)).toFixed(4)} mm`);
  }
  assert.equal((await r.twin.state()).motor_stalled, 0);
  const before = r.output.length;
  await r.gcode('DUMP_TMC STEPPER=stepper_x');
  assert(r.output.slice(before).join('\n').includes('DRV_STATUS'));
}

async function heat(r: Rig, heater: string, script: string, goal: number, limit: number, field: 'temp_hotend' | 'temp_bed'): Promise<void> {
  const reading = async (): Promise<number> => number((await r.query(heater)).temperature);
  await r.gcode(script);
  const start = r.now();
  let peak = 0;
  while (peak < goal - 1) {
    assert(r.now() - start < limit, `${heater}: ${peak} C after ${limit} s`);
    peak = Math.max(peak, await reading());
    await r.sleep(0.25);
  }
  const took = r.now() - start;
  while (r.now() < start + took + 15) {
    peak = Math.max(peak, await reading());
    await r.sleep(0.25);
  }
  const end = await reading();
  const plant = (await r.twin.state())[field];
  console.log(`  ${heater} at ${goal} C after ${took.toFixed(0)} s, peak ${peak.toFixed(1)}, 15 s later klipper reads ${end}, plant ${plant.toFixed(1)}`);
  assert(Math.abs(end - goal) < 3 && peak < goal + 6 && Math.abs(end - plant) < 6);
}

type Move = readonly [Point, Point];

/** From the nearest of the moves at the same height. */
function pathDistance(p: Point, moves: readonly Move[]): number {
  let best = Infinity;
  for (const [a, b] of moves) {
    if (Math.abs(p[2] - b[2]) > 0.05) continue;
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    const n = dx * dx + dy * dy;
    const t = n === 0 ? 0 : Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / n));
    best = Math.min(best, Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy));
  }
  return best;
}

/** The first lines of a .gx file. */
function readGx(count: number): string[] {
  const data = readFileSync(given('GX'));
  const lines = data.toString('utf8', data.readUInt32LE(0x18)).split(/\r?\n/).map((x) => x.replace(/;.*/, '').trim());
  // The bed has its own scenario, and the nozzle is hot before the start.
  return lines.filter((x) => x && !/^(M190|M104|M73)/.test(x)).slice(0, count);
}

/**
 * The moves, the last position and the filament of a file.
 *
 * The moves are those that extrude and the travels next to them: pressure
 * advance smooths the extruder over 40 ms (pressure_advance_smooth_time), so it
 * starts up to 20 ms before a line and stops as much after it.
 */
function follow(lines: readonly string[], from: Point): { moves: Move[]; end: Point; filament: number } {
  const moves: Move[] = [];
  let [pos, extruded, filament, relative, printed] = [from, 0, 0, false, false];
  let travel: Move | undefined;
  for (const line of lines) {
    const w = Object.fromEntries([...line.matchAll(/\b([XYZE])(-?[\d.]+)/g)].map((m) => [m[1], Number(m[2])])) as Partial<Record<'X' | 'Y' | 'Z' | 'E', number>>;
    if (line === 'M82' || line === 'M83') relative = line === 'M83';
    else if (line.startsWith('G92')) extruded = w.E ?? extruded;
    else if (/^G1\b/.test(line)) {
      const next: Point = [w.X ?? pos[0], w.Y ?? pos[1], w.Z ?? pos[2]];
      let pushed = 0;
      if (w.E !== undefined) {
        pushed = relative ? w.E : w.E - extruded;
        extruded = w.E;
        filament += pushed;
      }
      if (next.some((v, i) => v !== pos[i])) {
        const move: Move = [pos, next];
        if (pushed > 0) {
          if (travel) moves.push(travel);
          moves.push(move);
          travel = undefined;
        } else {
          if (printed) moves.push(move);
          travel = move;
        }
        printed = pushed > 0;
      }
      pos = next;
    }
  }
  return { moves, end: pos, filament };
}

/** The largest distance of a printed line's end or middle from the moves. */
function offPath(records: readonly Deposit[], moves: readonly Move[]): number {
  let most = 0;
  let last: Point | undefined;
  for (const d of records) {
    const point: Point = [d.x, d.y, d.z];
    if (last && d.flags & Ad5mDepFlag.AD5M_DEP_EXTRUDE && !(d.flags & Ad5mDepFlag.AD5M_DEP_DISCONTINUITY)) {
      const middle: Point = [(last[0] + d.x) / 2, (last[1] + d.y) / 2, (last[2] + d.z) / 2];
      most = Math.max(most, pathDistance(point, moves), pathDistance(middle, moves));
    }
    last = point;
  }
  return most;
}

const PRINT_LINES = 260;

async function print(r: Rig): Promise<void> {
  const lines = readGx(PRINT_LINES);
  // Input shaping moves the real path off the commanded one by design, so it
  // is off for the comparison.
  await r.gcode('SET_INPUT_SHAPER SHAPER_FREQ_X=0 SHAPER_FREQ_Y=0\nM104 S220\nG28', 90);
  await r.gcode('G1 X0 Y0 Z10 F6000\nM109 S220\nG92 E0', 120);
  const first = await r.twin.state();
  const { moves, end, filament } = follow(lines, [0, 0, 10]);
  const began = r.now();
  for (let i = 0; i < lines.length; i += 20) await r.gcode(lines.slice(i, i + 20).join('\n'), 60);
  const error = await r.at(end, 0.05);
  const s = await r.twin.state();
  const pushed = s.filament_mm - first.filament_mm;
  const records = r.twin.deposits(first.dep_head);
  const off = offPath(records, moves);
  console.log(
    `  ${lines.length} lines in ${(r.now() - began).toFixed(0)} s, ${records.length} deposits, worst ${off.toFixed(4)} mm off the path, ` +
      `end error ${error.toFixed(4)} mm, filament ${pushed.toFixed(2)} of ${filament.toFixed(2)} mm`,
  );
  assert(records.length && off <= 0.05);
  assert(Math.abs(pushed - filament) < 0.1);
  assert.equal(s.motor_stalled, 0);
  assert.equal((await r.query('webhooks')).state, 'ready');
}

/** The nozzle trips the load cell board on a bed that is tilted by hand. */
async function probe(r: Rig): Promise<void> {
  await r.twin.command('BED_TILT', [], [0.4, 0]);
  await r.gcode('G28\nSET_PIN PIN=level_h1 VALUE=1\nG90', 120);
  const height = async (x: number): Promise<number> => {
    await r.gcode(`G1 Z6 F1500\nG1 X${x} Y0 F12000\nPROBE`, 120);
    const line = lastLine(r, /probe at|Result/);
    console.log(`  ${line?.trim()}`);
    return numbers(line).at(-1)!;
  };
  const left = await height(-80);
  const right = await height(80);
  console.log(`  height difference over 160 mm: ${(right - left).toFixed(3)} mm`);
  await r.gcode(`G1 Z${(right - 0.2).toFixed(3)} F300\nM400`, 60);
  await r.sleep(1.5);
  const grams = number((await r.query('temperature_sensor weightValue')).temperature);
  const plant = (await r.twin.state()).weight_g;
  console.log(`  0.2 mm below the trip: klipper reads ${grams} g, plant ${plant.toFixed(0)}`);
  assert(grams > 100 && Math.abs(grams - plant) < 20);
  await r.gcode('G1 Z20 F1500\nM400', 60);
  await r.twin.command('FAULT', [Ad5mFault.AD5M_FAULT_AXIS_BLOCKED, 1]);
  await r.gcode('G1 X-80 Y-60 F12000\nM400', 60);
  await r.sleep(0.2);
  const [x, y] = await r.pos();
  console.log(`  blocked axis: commanded -80 -60, plant ${x.toFixed(2)} ${y.toFixed(2)}`);
  assert(Math.abs(right - left) > 0.1);
  assert(largest([x + 80, y + 60]) > 1);
  assert.equal((await r.query('webhooks')).state, 'ready');
}

/** The first line of Klipper's reason. */
async function shutdown(r: Rig, seconds: number): Promise<string> {
  const end = r.now() + seconds;
  while (r.now() < end) {
    const info = await r.call('info');
    if (info.state === 'shutdown') return String(info.state_message).split('\n')[0]!;
    await r.sleep(0.1);
  }
  throw new TimeoutError(`no shutdown within ${seconds} s`);
}

async function faults(r: Boards): Promise<void> {
  const before = number((await r.query('extruder')).temperature);
  await r.twin.command('FAULT', [Ad5mFault.AD5M_FAULT_THERM_HOTEND_SHORT, 1]);
  console.log(`  shorted hotend thermistor at ${before.toFixed(1)} C: ${await shutdown(r, 10)}`);
  await r.twin.command('FAULT', [Ad5mFault.AD5M_FAULT_THERM_HOTEND_SHORT, 0]);
  await r.gcode('FIRMWARE_RESTART');
  await r.sleep(2);
  r.disconnect();
  await r.ready();
  await r.twin.command('FAULT', [Ad5mFault.AD5M_FAULT_EBOARD_UART_CUT, 1]);
  console.log(`  eboard line cut: ${await shutdown(r, 20)}`);
}

async function open(r: Rig): Promise<void> {
  await r.twin.command('FAULT', [Ad5mFault.AD5M_FAULT_THERM_HOTEND_OPEN, 1]);
  await r.sleep(5);
  const info = await r.call('info');
  console.log(`  open hotend thermistor: ${String(info.state)}, klipper reads ${number((await r.query('extruder')).temperature)} C`);
}

async function adxl(r: Rig): Promise<void> {
  await r.gcode('ACCELEROMETER_QUERY');
  const line = lastLine(r, /accelerometer values/);
  console.log(`  ${line}`);
  assert(Math.abs(Math.hypot(...numbers(line).slice(0, 3)) - 9806) < 1500);
}

/**
 * Sends "H1" until the load cell confirms, as the stock UI does.
 *
 * One request can go without an answer. The mainboard also asks for the weight
 * every 200 ms ("H7"). When the answer to H1 follows that weight without a
 * pause, both are one burst on UART5, and UART5_IRQHandler() looks only at its
 * start. checkLevelPinStatus() in firmwareExe therefore makes ten attempts of
 * two requests each, with these pauses.
 */
async function tare(r: Rig): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    for (const value of [0, 1, 0, 1]) {
      await r.gcode(`SET_PIN PIN=level_h1 VALUE=${value}`);
      await r.sleep(0.5);
    }
    if ((await r.query('gcode_button check_level_pin')).state === 'PRESSED') return;
    await r.sleep(1);
  }
  throw new Error('no answer to level_h1 in ten attempts');
}

async function sensors(r: Rig): Promise<void> {
  const seen = async (): Promise<boolean> => (await r.query('filament_switch_sensor e0_sensor')).filament_detected === true;
  const button = (name: string, state: string) => async (): Promise<boolean> => (await r.query(`gcode_button ${name}`)).state === state;

  await r.gcode('DUMP_TMC STEPPER=stepper_x REGISTER=MSCNT');
  // The chip stands in the middle of a microstep, here of 16 units.
  assert.match(r.output.join('\n'), /mscnt=8/);
  await r.gcode('DUMP_TMC STEPPER=extruder REGISTER=IOIN');
  // Klipper starts with the pin low, which pushes filament.
  const ioin = lastLine(r, /IOIN/);
  assert(ioin && !ioin.includes('dir=1'), ioin);
  await r.wait('filament seen', seen, 3);
  await r.twin.command('INPUT', [Ad5mInput.AD5M_IN_FILAMENT, 0]);
  await r.wait('runout', async () => !(await seen()), 3);
  await r.twin.command('INPUT', [Ad5mInput.AD5M_IN_FILAMENT, 1]);
  await r.wait('filament back', seen, 3);
  await tare(r);
  await r.gcode('SET_PIN PIN=level_h1 VALUE=0\nSET_PIN PIN=level_clear VALUE=1');
  await r.wait('level_clear', button('check_level_pin', 'RELEASED'), 5);
  await r.gcode('SET_FAN_SPEED FAN=chamber_fan SPEED=0.5\nM106 S128\nSET_LED LED=chamber_led WHITE=1\nSET_SERVO SERVO=my_servo ANGLE=115');
  await r.sleep(1.5);
  const s = await r.twin.state();
  const [weight, tvoc] = [await r.query('temperature_sensor weightValue'), await r.query('temperature_sensor tvocValue')];
  console.log(
    `  weight ${JSON.stringify(weight)}, tvoc ${JSON.stringify(tvoc)}, fan part ${s.fan_part.toFixed(2)} chamber ${s.fan_chamber.toFixed(2)} ` +
      `led ${s.led_chamber.toFixed(2)} servo ${s.servo_deg.toFixed(1)}`,
  );
  console.log(`  duty of PC6 is ${s.fan_chamber.toFixed(4)}`);
  assert(Math.abs(s.fan_part - 0.5) < 0.05);
  assert(Math.abs(s.fan_chamber - 0.5) < 0.05);
  assert(s.led_chamber > 0.95 && Math.abs(s.servo_deg - 115) < 2);

  await r.twin.command('INPUT', [Ad5mInput.AD5M_IN_POWER_BTN, 1]);
  await r.wait('power button', button('btn_power', 'PRESSED'), 3);
  await r.twin.command('INPUT', [Ad5mInput.AD5M_IN_POWER_BTN, 0]);
  await r.gcode('SET_PIN PIN=clear_power_off VALUE=1');
  await r.wait('button cleared', button('btn_power', 'RELEASED'), 3);
  await r.gcode('SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=45');
  await r.wait('warm bed', async () => (await r.twin.state()).temp_bed > 35, 60);
  await r.gcode('SET_PIN PIN=power_off VALUE=0');
  await switchedOff(r);
}

/** PC14 has cut the supply: dark, but the heat in the bed still moves. The button starts the boards again. */
async function switchedOff(r: Rig): Promise<void> {
  const off = async (): Promise<boolean> => ((await r.twin.state()).inputs & Ad5mInput.AD5M_IN_SWITCHED_OFF) !== 0;
  assert((await r.twin.state()).features & Ad5mFeature.AD5M_FEATURE_POWER);
  await r.wait('switched off', off, 3);
  await r.sleep(3);
  const a = await r.twin.state();
  await r.sleep(3);
  const b = await r.twin.state();
  console.log(`  off: ${b.power_w.toFixed(2)} W, bed ${a.temp_bed.toFixed(2)} to ${b.temp_bed.toFixed(2)} C in ${((b.vtime_ns - a.vtime_ns) / 1e9).toFixed(1)} s`);
  for (const k of ['power_w', 'led_chamber', 'motor_enabled', 'fan_part', 'fan_chamber', 'duty_bed'] as const) assert(b[k] < 0.01, `${k}: ${b[k]}`);
  assert(b.temp_bed > 30 && b.temp_bed !== a.temp_bed);
  await r.twin.command('INPUT', [Ad5mInput.AD5M_IN_POWER_BTN, 1]);
  await r.wait('on by the button', async () => !(await off()), 3);
  await r.wait('electronics that draw power', async () => (await r.twin.state()).power_w > 5, 10);
}

/** The mains switch while filament is pushed, heaters and fans on. */
async function power(r: Rig): Promise<void> {
  const [door, clog] = [Ad5mInput.AD5M_IN_DOOR_CLOSED, Ad5mFault.AD5M_FAULT_NOZZLE_CLOG];
  await r.gcode('SET_FAN_SPEED FAN=fanM106 SPEED=1\nM104 S220\nM140 S50\nSET_FAN_SPEED FAN=chamber_fan SPEED=1\nSET_LED LED=chamber_led WHITE=1', 120);
  await r.wait('nozzle at 200', async () => (await r.twin.state()).temp_hotend > 200, 150);
  await r.twin.command('INPUT', [door, 0]);
  await r.twin.command('FAULT', [clog, 1]);
  // An axis would have to be homed, which a busy host makes fail.
  await r.gcode('M83\nG1 E30 F180');
  await r.sleep(1.5);
  const a = await r.twin.state();
  const all = JSON.stringify(a);
  assert(a.motor_enabled && a.power_w > 20 && a.fan_part > 0.9, all);
  assert(a.led_chamber > 0.9 && a.fan_chamber > 0.9, all);
  assert(largest(a.motor_step_hz) > 100, all);
  assert(a.features & Ad5mFeature.AD5M_FEATURE_RESTART);
  await r.twin.command('RESET');
  await r.wait('the reset', async () => (await r.twin.state()).motor_enabled === 0, 0.5);
  const b = await r.twin.state();
  await r.sleep(2);
  const c = await r.twin.state();
  // Duties are low-passed over 100 ms.
  for (const k of ['fan_part', 'fan_chamber', 'led_chamber', 'duty_hotend', 'duty_bed', 'motor_enabled'] as const) assert(c[k] < 1e-3, `${k}: ${a[k]}, ${b[k]}, ${c[k]}`);
  assert.equal(largest(c.motor_step_hz), 0);
  const pushed = b.filament_mm - a.filament_mm;
  assert(pushed >= 0 && pushed < 2, String(pushed));
  for (const k of ['pos_x', 'pos_y', 'pos_z', 'filament_mm', 'motor_steps', 'inputs', 'faults'] as const) assert.deepEqual(c[k], b[k], k);
  for (const k of ['pos_x', 'pos_y', 'pos_z', 'inputs', 'faults'] as const) assert.equal(b[k], a[k], k);
  assert(!(c.inputs & door) && c.faults === clog);
  assert(c.dep_head >= a.dep_head && c.vtime_ns > a.vtime_ns);
  assert(a.temp_hotend - 15 < c.temp_hotend && c.temp_hotend < b.temp_hotend + 3);
  assert(Math.abs(c.temp_bed - a.temp_bed) < 3);
  console.log(`  cut at ${a.power_w.toFixed(0)} W: nozzle ${a.temp_hotend.toFixed(1)}, 2 s later ${c.temp_hotend.toFixed(1)}; filament ${pushed.toFixed(2)} mm further`);
}

/**
 * These home. A busy host delays a Klipper beside the emulator past the 25 ms
 * that allows, so they run in guest-motion.ts only.
 */
export const MOTION: Record<string, (r: Rig) => Promise<void>> = { home, print, probe };

/** The number is QEMU's shift. Both MCUs share the instruction budget: 125 MIPS at 3, 62 at 4. Less runs faster; Klipper shuts down when an MCU cannot keep up. */
export const BOARDS: Record<string, [shift: number, run: (r: Boards) => Promise<void>]> = {
  hotend: [5, (r) => heat(r, 'extruder', 'M104 S200', 200, 100, 'temp_hotend')],
  bed: [5, (r) => heat(r, 'heater_bed', 'M140 S50', 50, 180, 'temp_bed')],
  faults: [4, faults],
  open: [3, open],
  adxl: [4, adxl],
  sensors: [4, sensors],
  power: [5, power],
};
