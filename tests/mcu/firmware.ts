// Cases of the stock firmware on its own: identify, clock, steps, pins, sensors.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { QEMU } from '../lib/paths.ts';
import { now } from '../lib/wait.ts';
import {
  both, bytes, check, checkDictionary, CLOCK_HZ, eboard, eboardBoot, type Event, FLASH, IDLE_SKIP, type Link, Machine, MAINBOARD, mainboard, pin,
  SRAM, warmReset, words,
} from './machine.ts';
import type { Params } from './protocol.ts';

/** A case starts its board and returns what it found. */
export interface Case { start: (dir: string) => Promise<Machine>; body: (m: Machine, dir: string) => Promise<string> }

// periodic_event() in Klipper's sched.c wakes all tasks at multiples of this.
const WAKE_CLOCKS = CLOCK_HZ / 10;
const UNREAD_CLOCKS = 7 * CLOCK_HZ;

export const burst = (us: number): string[] => ['-global', `n32g455-tim.burst-us=${us}`];

export const stepperConfig = (oid: number, step: string, dir: string): [string, Params] =>
  ['config_stepper', { oid, step_pin: pin(step), dir_pin: pin(dir), invert_step: 0, step_pulse_ticks: 288 }];

export const outputConfig = (oid: number, name: string): [string, Params] =>
  ['config_digital_out', { oid, pin: pin(name), value: 0, default_value: 0, max_duration: 0 }];

const levels = (events: readonly Event[]): number[] => events.map((e) => e.values[0]!);
const alternates = (got: readonly number[], count: number): boolean => got.length === count && got.every((v, i) => v === 1 - (i % 2));
const gapsOf = (times: readonly number[]): number[] => times.slice(1).map((t, i) => t - times[i]!);

async function identifyMainboard(m: Machine): Promise<string> {
  const info = await m.identify();
  checkDictionary(info);
  const r = await m.query('config', 'get_config');
  check(r.is_config === 0 && r.is_shutdown === 0, `config: ${JSON.stringify(r)}`);
  return `${Object.keys(info.commands).length} commands, dictionary equal`;
}

/** Hangs the firmware in Default_Handler until the IWDG resets the chip. */
async function hang(m: Machine): Promise<void> {
  // NVIC: enable the unused WWDG interrupt, then make it pending.
  await m.send('debug_write', { order: 2, addr: 0xe000e100, val: 1 });
  m.write(m.frame('debug_write', { order: 2, addr: 0xe000e200, val: 1 }));
}

/** Handshake with the boot loader, identify, and a warm reset past the boot loader. */
export async function identifyEboard(m: Machine): Promise<string> {
  await eboardBoot(m);
  checkDictionary(await m.identify());
  const before = await m.uptime();
  check(!(await warmReset(m)).includes('Ready'), 'bootloader stayed after a warm reset');
  const after = await m.uptime();
  check(after < before, `uptime ${before} before the reset, ${after} after it`);
  checkDictionary(await m.identify());
  // The boot loader takes the flag back: the next reset stays in it.
  await hang(m);
  await m.recvUntil('Ready.\r\n');
  return 'handshake, dictionary equal, one warm reset skips the bootloader';
}

/**
 * Two edges 14.4 M clocks apart must be 100 ms of virtual time apart.
 * The board first runs for more than `upFor` virtual seconds.
 */
async function clock(m: Machine, upFor = 0): Promise<string> {
  await m.identify();
  while ((await m.uptime()) <= upFor * CLOCK_HZ) await Bun.sleep(50);
  await m.configure(1, outputConfig(0, 'C14'));
  const up = await m.uptime();
  // A board that runs ahead of the host needs more time for the commands.
  const start = up + (upFor ? 5 * CLOCK_HZ : CLOCK_HZ / 4);
  for (const [i, on] of [1, 0, 1].entries()) {
    await m.send('queue_digital_out', { oid: 0, clock: (start + (i * CLOCK_HZ) / 10) >>> 0, on_ticks: on });
  }
  const events = await m.waitPins('out', 'C14', 3);
  check(Bun.deepEquals(levels(events), [1, 0, 1]), `levels: ${JSON.stringify(events)}`);
  const gaps = gapsOf(events.map((e) => e.ns));
  check(gaps.every((g) => Math.abs(g - 100_000_000) < 5000), `gaps in ns: ${gaps}`);
  check(m.pins('oe', 'C14')[0]!.ns < events[0]!.ns, 'driven before enabled');
  // The clock counts from the reset at virtual time 0, less the start of the
  // firmware. A wrap too many or too few is 29.8 s.
  const boot = events[0]!.ns / 1e9 - start / CLOCK_HZ;
  check(boot >= 0 && boot < 10, `uptime ${(up / CLOCK_HZ).toFixed(3)} s is ${boot.toFixed(3)} s off`);
  return `up ${(up / CLOCK_HZ).toFixed(1)} s, 14.4 M clocks took ${gaps} ns, boot ${boot.toFixed(4)} s`;
}

/**
 * Queues moves and returns their step edges, none moved by a woken task.
 *
 * While a task is awake, SysTick_Handler puts off a timer that is due within
 * 2 us, a step or the end of its pulse, by 5 us (TIMER_DEFER_REPEAT_TICKS in
 * Klipper's armcm_timer.c). A received command wakes a task, and so does
 * periodic_event() every 100 ms. So the moves lie between two of these events,
 * and the board must have handled all commands before the first step. If the
 * host was too slow for that, the moves run again with more time.
 */
async function runSteps(m: Machine, step: string, edges: number, ...commands: [string, Params][]): Promise<Event[]> {
  for (const lead of [1, 4, 8]) {
    const have = m.pins('out', step).length;
    const { resent } = m;
    const start = (Math.floor((await m.uptime()) / WAKE_CLOCKS) + 10 * lead + 1) * WAKE_CLOCKS + CLOCK_HZ / 1000;
    await m.send('reset_step_clock', { oid: 0, clock: start >>> 0 });
    for (const [name, args] of commands) await m.send(name, { oid: 0, ...args });
    const left = start - (await m.uptime());
    const events = (await m.waitPins('out', step, have + edges)).slice(have);
    check(events.at(-1)!.ns - events[0]!.ns < 98_000_000, 'moves longer than 98 ms');
    // A frame sent twice may arrive again while the steps run.
    if (left > CLOCK_HZ / 100 && m.resent === resent) return events;
  }
  throw new Error('commands reached the board after the first step');
}

/** X stepper of the stock config: PC1 step, PC0 dir. */
async function stepper(m: Machine, step = 'C1', dir = 'C0'): Promise<string> {
  await m.identify();
  await m.configure(1, stepperConfig(0, step, dir));
  const events = await runSteps(
    m, step, 1200,
    ['set_next_step_dir', { dir: 1 }], ['queue_step', { interval: 14400, count: 500, add: 0 }],
    ['set_next_step_dir', { dir: 0 }], ['queue_step', { interval: 28800, count: 100, add: -100 }],
  );
  await Bun.sleep(200);
  const runs = m.pins('out', step).length / 1200;
  check(Number.isInteger(runs), 'extra step edges');
  check(alternates(levels(events), 1200), 'step levels do not alternate');
  const rise = events.filter((e) => e.values[0] === 1).map((e) => e.ns);
  const jitter = Math.max(...gapsOf(rise.slice(0, 500)).map((g) => Math.abs(g - 100_000)));
  check(Math.abs(rise[499]! - rise[0]! - 499 * 100_000) < 5000, 'average step rate');
  check(jitter < 15_000, `jitter: ${jitter}`);
  const shortest = Math.min(...rise.map((ns, i) => events[2 * i + 1]!.ns - ns));
  check(shortest >= 2000, `pulse shorter than 2 us: ${shortest}`);
  // interval_n = 28800 - 100 n: the ramp ends at 18900 clocks.
  const ramp = rise[599]! - rise[500]!;
  let want = 0;
  for (let n = 1; n < 100; n++) want += ((28800 - 100 * n) * 1e9) / CLOCK_HZ;
  check(Math.abs(ramp - want) < 15_000, `ramp ${ramp} ns, expected ${want}`);
  const dirs = levels(m.pins('out', dir));
  check(alternates(dirs, 2 * runs), `dir edges: ${dirs}`);
  const { pos } = await m.query('stepper_position', 'stepper_get_position', { oid: 0 });
  check(pos === 400 * runs, `position after ${runs} runs: ${pos}`);
  return `1200 edges, 10 kHz, worst jitter ${jitter} ns, position ${pos}`;
}

/**
 * The firmware delays a step due just after periodic_event().
 * This shows where the event lies, which runSteps() relies on.
 */
async function stepAtWake(m: Machine, step = 'C1', dir = 'C0'): Promise<string> {
  await m.identify();
  await m.configure(1, stepperConfig(0, step, dir));
  const late: number[] = [];
  for (const [i, after] of [100, CLOCK_HZ / 1000].entries()) {
    const due = (Math.floor((await m.uptime()) / WAKE_CLOCKS) + 11) * WAKE_CLOCKS + after;
    await m.send('reset_step_clock', { oid: 0, clock: (due - 14400) >>> 0 });
    await m.send('queue_step', { oid: 0, interval: 14400, count: 3, add: 0 });
    const events = (await m.waitPins('out', step, 6 * (i + 1))).slice(6 * i);
    late.push(events[0]!.ns + 100_000 - events[2]!.ns);
  }
  check(late[0]! > 4000 && late[0]! < 7000, `0.7 us after the event: ${late[0]} ns late`);
  check(Math.abs(late[1]!) < 1000, `1 ms after the event: ${late[1]} ns late`);
  return `0.7 us after the event ${late[0]} ns late, 1 ms after it ${late[1]} ns`;
}

/**
 * Times of step edges relative to the first one: 10 kHz, then 24.5 kHz, which
 * is the extruder pulling back at 37 mm/s in the stock print.
 */
async function stepEdges(m: Machine, step?: string, dir?: string): Promise<number[]> {
  await stepper(m, step, dir);
  const slow = m.pins('out', step ?? 'C1').slice(-1200);
  const fast = await runSteps(m, step ?? 'C1', 4000, ['queue_step', { interval: 5880, count: 2000, add: 0 }]);
  return [slow, fast].flatMap((part) => part.map((e) => e.ns - part[0]!.ns));
}

/** burst-us=200 leaves the step times alone: `m` runs without it. */
async function stepperBurst(m: Machine, dir: string, open: (dir: string, extra: string[]) => Promise<Machine>, axis: [] | [step: string, dir: string], ready: (m: Machine) => Promise<void>): Promise<string> {
  await ready(m);
  const exact = await stepEdges(m, ...axis);
  mkdirSync(join(dir, 'burst'));
  const other = await open(join(dir, 'burst'), burst(200));
  try {
    await ready(other);
    const got = await stepEdges(other, ...axis);
    check(got.length === exact.length, `${got.length} edges, not ${exact.length}`);
    const worst = Math.max(...exact.map((t, i) => Math.abs(t - got[i]!)));
    // One run of the tick handler may be in progress when a step is due.
    check(worst < 1000, `a step edge moved by ${worst} ns`);
    return `${exact.length} edges at most ${worst} ns apart with burst-us 0 and 200`;
  } finally {
    await other.close();
  }
}

/** Bed thermistor PC3 on ADC2; the test machine feeds 0.25 VREF. */
async function adc(m: Machine): Promise<string> {
  await m.identify();
  await m.configure(1, ['config_analog_in', { oid: 0, pin: pin('C3') }]);
  await m.send('query_analog_in', {
    oid: 0, clock: ((await m.clock()) + CLOCK_HZ / 10) >>> 0, sample_ticks: CLOCK_HZ / 1000, sample_count: 8, rest_ticks: CLOCK_HZ / 10,
    min_value: 0, max_value: 0xffff, range_check_count: 4,
  });
  const values = [(await m.wait('analog_in_state')).value, (await m.wait('analog_in_state')).value];
  check(values.every((v) => v === 8 * 1024), `values: ${values}`);
  return '8 samples sum to 8192';
}

/** Hardware PWM on PC9 (TIM3 channel 4) reaches the PWM sink. */
async function pwm(m: Machine): Promise<string> {
  await m.identify();
  await m.configure(1, ['config_pwm_out', { oid: 0, pin: pin('C9'), cycle_ticks: CLOCK_HZ / 1000, value: 51, default_value: 0, max_duration: 0 }]);
  await m.send('queue_pwm_out', { oid: 0, clock: ((await m.clock()) + CLOCK_HZ / 5) >>> 0, value: 204 });
  let events = await m.waitPins('pwm', 'C9', 2);
  while (events.at(-1)!.values[0]! < 0.79) {
    m.left();
    await Bun.sleep(50);
    events = m.pins('pwm', 'C9');
  }
  const last = events.at(-1)!.values;
  check(levels(events).some((v) => Math.abs(v - 0.2) < 1e-3), `no 20 % duty: ${JSON.stringify(events)}`);
  check(Math.abs(last[0]! - 0.8) < 1e-3, `final duty: ${last}`);
  check(!m.pins('out', 'C9').length, 'carrier leaked to pin-out');
  return `duty 0.2 then 0.8 at ${last[1]!.toFixed(1)} Hz`;
}

/** The single-wire pin PC2 must turn around for the TMC2209 reply. */
async function tmcuart(m: Machine): Promise<string> {
  await m.identify();
  const p = pin('C2');
  await m.configure(1, ['config_tmcuart', { oid: 0, rx_pin: p, pull_up: 1, tx_pin: p, bit_time: CLOCK_HZ / 40000 }]);
  const start = m.pins('oe', 'C2').length;
  // Read IFCNT with start and stop bits, as extras/tmc_uart.py sends it.
  const message = [0xf5, 0x00, 0x02];
  let crc = 0;
  for (const byte of message) {
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (((crc >> 7) ^ (byte >> bit)) & 1 ? 0x07 : 0)) & 0xff;
  }
  // Least significant bit first: 10 bits per byte, 0 before and 1 behind it.
  const bits = [...message, crc].flatMap((byte) => [0, ...Array.from({ length: 8 }, (_, i) => (byte >> i) & 1), 1]);
  const data = Buffer.alloc(5);
  bits.forEach((bit, i) => (data[i >> 3]! |= bit << (i & 7)));
  const r = await m.query('tmcuart_response', 'tmcuart_send', { oid: 0, write: data, read: 10 });
  check(r.read instanceof Uint8Array && !r.read.length, `reply from nobody: ${JSON.stringify(r)}`);
  const oe = levels(m.pins('oe', 'C2').slice(start));
  check(Bun.deepEquals(oe, [0, 1]), `pin-oe while reading: ${oe}`);
  check(m.pins('out', 'C2').length > 10, 'no bits on the wire');
  return 'pin-oe drops for the reply window';
}

/** UART4 and UART5: DMA both ways and the idle interrupt. */
async function sensorUarts(m: Machine): Promise<string> {
  await m.identify();
  // The load cell gets "H7 " at boot. The air sensor is polled every 200 ms
  // with ten bytes that start "12" (uart4_tx_buf) from DMA2 channel 5.
  await m.recvUntil('H7 ', 4);
  await m.recvUntil(`12${'\0'.repeat(8)}`, 3);
  await m.configure(
    4, outputConfig(3, 'G2'), ['config_spi_without_cs', { oid: 0 }],
    ['config_thermocouple', { oid: 1, spi_oid: 0, thermocouple_type: 1 }], ['config_thermocouple', { oid: 2, spi_oid: 0, thermocouple_type: 2 }],
  );
  const start = ((await m.clock()) + CLOCK_HZ / 10) >>> 0;
  for (const oid of [1, 2]) {
    await m.send('query_thermocouple', { oid, clock: start, rest_ticks: CLOCK_HZ / 10, min_value: 0, max_value: 0xffffffff, max_invalid_count: 0 });
  }
  // Chip type 1 reports the second number of the load cell's H7 line, type 2
  // the air sensor word as tenths of a degree on a PT100 (thermocouple.c).
  const tvoc = 291;
  const degrees = Math.floor(tvoc / 10);
  const ratio = 1 + 0.0039083 * degrees - 5.775e-7 * degrees ** 2;
  const want = [345 << 12, Math.floor((ratio * 32768) / 4.3 + 0.5) << 1];
  const frame = [0xff, 0x86, 0, 0, tvoc >> 8, tvoc & 0xff, 0, 0];
  m.write(Buffer.from([...frame, -frame.slice(1).reduce((a, b) => a + b, 0) & 0xff]), 3);
  m.write('xxxxxxxxH7 12 345 6 \r\n', 4);
  const got: (Params[string] | undefined)[] = [undefined, undefined];
  const end = now() + 15;
  while (!Bun.deepEquals(got, want)) {
    check(now() < end, `sensor values ${got}, expected ${want}`);
    const r = await m.wait('thermocouple_result', 5);
    got[Number(r.oid) - 1] = r.value;
  }
  // The answer restarts the "H7 " poll. Setting PG2 sends "H1 "
  // (gpio_out_write in ff_gpio_write.c).
  await m.recvUntil('H7 ', 4);
  await m.send('update_digital_out', { oid: 3, value: 1 });
  await m.recvUntil('H1 ', 4);
  return `load cell 345 and air sensor ${tvoc} decoded, H7 and H1 sent`;
}

/** A sensor UART nobody reads must not stall the machine. */
async function unreadUart(m: Machine): Promise<string> {
  // The air sensor poll sends 50 bytes/s; a socket holds about 280 of them.
  await m.identify();
  let up = 0;
  while ((up = Number((await m.query('uptime', 'get_uptime')).clock)) < UNREAD_CLOCKS) await Bun.sleep(100);
  return `alive after ${(up / CLOCK_HZ).toFixed(1)} s`;
}

/** A PC15 falling edge latches through EXTI15 (button 0). */
async function powerButton(m: Machine): Promise<string> {
  await m.identify();
  await m.configure(1, ['config_buttons', { oid: 0, button_count: 1 }], ['buttons_add', { oid: 0, pos: 0, pin: pin('C15'), pull_up: 1 }]);
  await m.drive('C15', 1);
  await m.send('buttons_query', { oid: 0, clock: ((await m.clock()) + CLOCK_HZ / 10) >>> 0, rest_ticks: CLOCK_HZ / 500, retransmit_count: 50, invert: 1 });
  const quiet = now() + 1;
  while (now() < quiet) await m.pump(quiet - now());
  const early = m.inbox.find(([name]) => name === 'buttons_state');
  check(!early, `event before the edge: ${JSON.stringify(early)}`);
  await m.drive('C15', 0);
  await m.drive('C15', 1);
  const { state } = await m.wait('buttons_state');
  check(state instanceof Uint8Array && state.length === 1 && state[0] === 0, `state: ${state}`);
  return 'edge latched after the pin was released';
}

/** The IWDG must reset a hung chip. */
async function watchdog(m: Machine): Promise<string> {
  await eboardBoot(m);
  await m.identify();
  await hang(m);
  await m.recvUntil('Ready.\r\n');
  return 'reset into the bootloader';
}

/** Two controllers in one machine keep separate memories, clocks and resets. */
async function bothMcus(m: Machine): Promise<string> {
  // The eboard first: its banners would fill a socket that nobody reads.
  const main = m.link;
  const other: Link = { port: 7, unread: Buffer.alloc(0), seq: 0 };
  m.link = other;
  await eboardBoot(m);
  checkDictionary(await m.identify());
  m.link = main;
  checkDictionary(await m.identify());
  m.link = other;
  await warmReset(m);
  await m.identify();
  const eboardUp = await m.uptime();
  m.link = main;
  const mainUp = await m.uptime();
  check(mainUp > eboardUp + CLOCK_HZ / 20, `mainboard was reset too: ${[mainUp, eboardUp]}`);
  return 'both dictionaries equal, eboard reset leaves the mainboard running';
}

/** idle-skip needs exactly one idle loop; the skip itself is not needed. */
async function skipRefused(_: Machine, dir: string): Promise<string> {
  const image = bytes(MAINBOARD);
  // ldrsb.w r3, [r5, #8]; cmp r3, #0; bne to the irq_poll() call
  const loop = Buffer.from('95f90830002bf9d1', 'hex');
  const at = image.indexOf(loop);
  check(at >= 0 && image.indexOf(loop, at + 1) < 0, 'test image');
  image[at + 6] = 0xf8;
  const other = join(dir, 'other.bin');
  writeFileSync(other, image);
  const command = [QEMU, '-M', 'ad5m-mainboard', '-display', 'none', '-nodefaults', '-kernel', other, ...IDLE_SKIP];
  const run = Bun.spawn(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: 20_000 });
  const told = await new Response(run.stderr).text();
  check((await run.exited) === 1, `exit status ${run.exitCode ?? run.signalCode}`);
  check(told.includes('occurs 0 times in flash, expected once'), told);
  return 'a changed loop stops the start with a message';
}

// At FLASH: the vectors of the stack, the reset and SysTick, then
//   reset: ldr r0, =0xE0001000; ldr r2, =0xE000E010; mov.w r4, #0x20000000
//          movs r1, #1; str r1, [r0]            DWT_CTRL
//          movw r1, #7999; str r1, [r2, #4]     1 ms of the 8 MHz HSI
//          movs r1, #0; str r1, [r2, #8]; str r1, [r4]; str r1, [r4, #4]
//          ldr r6, [r0, #4]; movs r1, #7; str r1, [r2]
//   1:     wfi; b 1b
//   tick:  ldr r1, [r0, #4]                     DWT_CYCCNT
//          subs r2, r1, r6; mov r6, r1; ldr r3, [r4]; cmp r2, r3
//          bls 2f; str r2, [r4]                 longest gap
//   2:     ldr r3, [r4, #4]; adds r3, #1; str r3, [r4, #4]; bx lr
const SLEEPER = Buffer.concat([
  words(0x20002000, FLASH + 0x41, ...new Array<number>(13).fill(0), FLASH + 0x65),
  Buffer.from(
    '0e480f4a4ff000540121016041f63f71516000219160216061604668'
    + '0721116030bffde741688a1b0e4623689a4200d92260636801336360'
    + '704700bf001000e010e000e0', 'hex'),
]);

function sleeper(dir: string, ...clockArgs: string[]): Promise<Machine> {
  const app = join(dir, 'sleeper');
  writeFileSync(app, SLEEPER);
  return Machine.open(dir, 'ad5m-mainboard', ['-kernel', app, ...clockArgs]);
}

/**
 * A core that sleeps between ticks gets each on time, however late the host.
 * Every pause leaves the host behind at the end of an idle period.
 */
async function lateIdle(m: Machine): Promise<string> {
  const [gap, ticks] = [SRAM, SRAM + 4];
  const bus = await m.qtest();
  const fiveMore = async (): Promise<void> => {
    const seen = await bus.r(ticks);
    await m.until(async () => (await bus.r(ticks)) >= seen + 5);
  };
  for (let i = 0; i < 5; i++) {
    await fiveMore();
    m.proc.kill('SIGSTOP');
    await Bun.sleep(20);
    m.proc.kill('SIGCONT');
  }
  await fiveMore();
  const late = (await bus.r(gap)) - 8000;
  check(late < 80, `a tick of 1 ms came ${(late / 8).toFixed(0)} us late`);
  return `${await bus.r(ticks)} ticks, none late`;
}

/** A board that runs ahead of the wall clock while it is idle. */
const fast = (dir: string): Promise<Machine> => mainboard(dir, [...IDLE_SKIP, '-icount', 'shift=1,sleep=off']);
/** With the lines of the sensors. */
const withSensors = (dir: string): Promise<Machine> => mainboard(dir, [], { ports: 5 });
/** `eboard` as a starter without more. */
export const plainEboard = (dir: string): Promise<Machine> => eboard(dir);
export const plainMainboard = (dir: string): Promise<Machine> => mainboard(dir);
export const booted = (body: (m: Machine) => Promise<string>) => async (m: Machine): Promise<string> => {
  await eboardBoot(m);
  return body(m);
};
const nothingFirst = async (): Promise<void> => {};

export const FIRMWARE: Record<string, Case> = {
  both_mcus: { start: (dir) => both(dir), body: bothMcus },
  eboard_identify: { start: plainEboard, body: identifyEboard },
  watchdog: { start: plainEboard, body: watchdog },
  mainboard_identify: { start: plainMainboard, body: identifyMainboard },
  clock: { start: plainMainboard, body: (m) => clock(m) },
  clock_up_30: { start: fast, body: (m) => clock(m, 30) },
  clock_up_60: { start: fast, body: (m) => clock(m, 60) },
  stepper: { start: plainMainboard, body: (m) => stepper(m) },
  step_at_wake: { start: plainMainboard, body: (m) => stepAtWake(m) },
  eboard_step_at_wake: { start: plainEboard, body: booted((m) => stepAtWake(m, 'B14', 'B15')) },
  stepper_burst: { start: (dir) => mainboard(dir, burst(0)), body: (m, dir) => stepperBurst(m, dir, mainboard, [], nothingFirst) },
  // The extruder of the stock config: PB14 step, PB15 dir.
  eboard_stepper_burst: { start: (dir) => eboard(dir, burst(0)), body: (m, dir) => stepperBurst(m, dir, eboard, ['B14', 'B15'], eboardBoot) },
  adc: { start: plainMainboard, body: adc },
  pwm: { start: plainMainboard, body: pwm },
  tmcuart: { start: plainMainboard, body: tmcuart },
  sensor_uarts: { start: withSensors, body: sensorUarts },
  unread_uart: { start: withSensors, body: unreadUart },
  late_idle: { start: (dir) => sleeper(dir), body: lateIdle },
  late_idle_align: { start: (dir) => sleeper(dir, '-icount', 'shift=0,sleep=on,align=on'), body: lateIdle },
  skip_refused: { start: plainMainboard, body: skipRefused },
  power_button: { start: plainMainboard, body: powerButton },
};
