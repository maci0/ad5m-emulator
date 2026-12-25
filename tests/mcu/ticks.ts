// Cases of the 100 kHz tick of the stock firmware: none is lost, bundled or charged.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GdbRemote } from '../lib/gdb.ts';
import { booted, burst, type Case } from './firmware.ts';
import {
  branch, bytes, check, CLOCK_HZ, DWT_CYCCNT, eboard, filled, FLASH, FLASH_SIZE, gdbAt, IDLE_SKIP, Machine, MAINBOARD, mainboard, poke,
  qmpAt, roundUp, words,
} from './machine.ts';
import { PAGE, reflash } from './rom.ts';

// Counters of TIM4_IRQHandler in the stock images: seconds modulo 60 and
// 1/100000 s. From the literals at 0x08005938 and, on the eboard, 0x08014b8c.
const MAIN_TICKS = { seconds: 0x2000018c, parts: 0x20000190 };
const EBOARD_TICKS = { seconds: 0x2000011c, parts: 0x20000120 };
const TICK_CLOCKS = CLOCK_HZ / 100_000;
const TIM4 = 0x40000800;
const TIM4_VECTOR = 16 + 30;
// Any of these makes the timer more than a source of update interrupts:
// offset, value, value of the running firmware
const TIM4_OTHER_USES: [use: string, reg: number, value: number, normal: number][] = [
  ['a compare channel', 0x20, 0x1, 0x0],
  ['trigger output', 0x04, 0x20, 0x0],
  ['slave mode', 0x08, 0x4, 0x0],
  ['a DMA request', 0x0c, 0x101, 0x1],
];

const minute = (ticks: number): number => ((ticks % 6_000_000) + 6_000_000) % 6_000_000;

/** The clock and the ticks that the handler has counted, of one moment. */
async function sample(g: GdbRemote, at = MAIN_TICKS): Promise<{ clock: number; ticks: number }> {
  const clock = await g.word(DWT_CYCCNT);
  return { clock, ticks: ((await g.word(at.seconds)) & 0xff) * 100_000 + (await g.word(at.parts)) };
}

/** Watches the tick for a time. Returns its count and by how much its lag varied. */
async function tickLag(m: Machine, clocks: number, at = MAIN_TICKS): Promise<{ count: number; spread: number; lags: number[] }> {
  const first = await m.stopped((g) => sample(g, at));
  const lags = [0];
  let [passed, count] = [0, 0];
  while (lags.length < 20 || passed < clocks) {
    await Bun.sleep(20);
    const next = await m.stopped((g) => sample(g, at));
    passed = (next.clock - first.clock) >>> 0;
    count = minute(next.ticks - first.ticks);
    lags.push(Math.floor(passed / TICK_CLOCKS) - count);
  }
  return { count, spread: Math.max(...lags) - Math.min(...lags), lags };
}

/** Writes a register of the running machine and lets it settle. */
async function set(m: Machine, addr: number, value: number): Promise<void> {
  await m.stopped((g) => poke(g, addr, words(value)));
  await Bun.sleep(50);
}

/** No update interrupt is lost over one virtual second. */
async function tick(m: Machine, us: number): Promise<string> {
  await m.identify();
  const { count, spread, lags } = await tickLag(m, CLOCK_HZ);
  // The first sample may itself lag, so the bound holds both ways.
  check(spread <= Math.max(us / 10, 1) + 1, `ticks lost: ${lags}`);
  if (!us) return `${count} interrupts, never more than ${spread} behind`;
  check(spread > 2, `no bursts: ${lags}`);
  // ETRSEL alone does nothing; the stock eboard firmware leaves it set.
  await set(m, TIM4 + 0x04, 0x100);
  const external = await tickLag(m, CLOCK_HZ / 5);
  check(external.spread > 2, `no bursts with ETRSEL: ${external.lags}`);
  for (const [use, reg, value, normal] of TIM4_OTHER_USES) {
    for (const [now, single] of [[value, true], [normal, false]] as const) {
      await set(m, TIM4 + reg, now);
      const got = await tickLag(m, CLOCK_HZ / 5);
      check(got.spread <= 2 === single, `${use} ${single ? 'set' : 'cleared'}: ${got.lags}`);
    }
  }
  return `${count} interrupts, up to ${spread} together; single in four other uses`;
}

/** The eboard firmware as it sets up its timer gets bursts, loses no tick. */
async function eboardBurst(m: Machine): Promise<string> {
  await m.identify();
  const { count, spread, lags } = await tickLag(m, CLOCK_HZ, EBOARD_TICKS);
  check(spread > 2 && spread <= 21, `no bursts, or ticks lost: ${lags}`);
  return `${count} interrupts, up to ${spread} together`;
}

/**
 * All ticks of a burst are charged, not executed.
 *
 * SysTick counts all the time: a clock read there that the insn may not do
 * ends QEMU with "Bad icount read".
 */
async function tickSkip(m: Machine, on: boolean): Promise<string> {
  await m.identify();
  const [began, first] = [await m.uptime(), await m.counter('ticks-skipped')];
  let clocks = 0;
  while ((clocks = (await m.uptime()) - began) < 3 * CLOCK_HZ) await Bun.sleep(10);
  const share = ((await m.counter('ticks-skipped')) - first) / (clocks / TICK_CLOCKS);
  check(on ? share > 0.95 && share < 1.02 : share === 0, `skipped ${share.toFixed(3)} of the ticks`);
  return `${share.toFixed(2)} of the ticks skipped`;
}

/** With burst-us=200 a one-shot still interrupts once, after one period. */
async function oneShot(m: Machine): Promise<string> {
  await m.identify();
  // No interrupt may be owed from a burst when the one-shot starts.
  await set(m, TIM4 + 0x20, 1);
  await Bun.sleep(50);
  let before = 0;
  let late = 0;
  // Nor may the CPU be stopped in the handler or with the flag raised.
  await m.until(() => m.stopped(async (g) => {
    if ((await g.word(TIM4 + 0x10)) & 1 || (await g.reg('xpsr')) & 0x1ff) return false;
    const ctrl1 = await g.word(TIM4);
    await poke(g, TIM4 + 0x20, words(0));
    await poke(g, TIM4, words(ctrl1 | 0x8));
    const start = await g.word(DWT_CYCCNT);
    before = await g.word(MAIN_TICKS.parts);
    const handler = await g.word((await g.word(0xe000ed08)) + 4 * TIM4_VECTOR);
    await g.runTo((handler & ~1) >>> 0);
    late = ((await g.word(DWT_CYCCNT)) - start) >>> 0;
    return true;
  }), 0.003);
  await Bun.sleep(100);
  const [count, running] = await m.stopped(async (g) => [((await g.word(MAIN_TICKS.parts)) - before + 100_000) % 100_000, (await g.word(TIM4)) & 1]);
  check(late <= 2 * TICK_CLOCKS, `one-shot after ${late} clocks`);
  check(count === 1 && !running, `${count} interrupts, enabled ${running}`);
  return `one interrupt after ${late} clocks, then stopped`;
}

// In the stock mainboard image: the handler of TIM4 (see n32g455-tick.c), which
// calls TIM_ClrIntPendingBit() on another page of the flash.
const TICK_HANDLER = 0x58e8;
const TICK_CLEAR = 0x7608;
// At the end of the image, reached from there: does what it did and counts the
// tick once more.
//   ldr r3, [r0, #16]; bic.w r1, r3, r1; str r1, [r0, #16]; ldr r3, [pc, #8]
//   ldr r1, [r3]; adds r1, #1; str r1, [r3]; bx lr; nop; .word MAIN_TICKS.parts
const TICK_TWICE = Buffer.concat([
  new Uint8Array(new Uint16Array([0x6903, 0xea23, 0x0101, 0x6101, 0x4b02, 0x6819, 0x3101, 0x6019, 0x4770, 0xbf00]).buffer),
  words(MAIN_TICKS.parts),
]);

/** The first page behind the mainboard image. */
const imageEnd = (): number => roundUp(bytes(MAINBOARD).length, PAGE);

/** What a tick adds to the counter of the handler, and the ticks skipped. */
async function tickRate(m: Machine): Promise<{ rate: number; skipped: number }> {
  await m.identify();
  const before = await m.counter('ticks-skipped');
  const first = await m.stopped(sample);
  const end = (await m.uptime()) + CLOCK_HZ;
  while ((await m.uptime()) < end) await Bun.sleep(10);
  const last = await m.stopped(sample);
  const rate = minute(last.ticks - first.ticks) / (((last.clock - first.clock) >>> 0) / TICK_CLOCKS);
  return { rate, skipped: (await m.counter('ticks-skipped')) - before };
}

const near = (got: number, want: number): boolean => Math.abs(got - want) < 0.05;

async function countsOnce(m: Machine): Promise<void> {
  check(near((await tickRate(m)).rate, 1), 'a tick does not count once');
}

/**
 * No tick is charged for code that is not the known one any more.
 *
 * The ROM loader changes one page at a time, so what was translated from the
 * other pages stays, over the reset too.
 */
async function newCode(m: Machine): Promise<string> {
  const old = filled(bytes(MAINBOARD), FLASH_SIZE);
  const end = imageEnd();
  const called = Buffer.from(old);
  called.set(branch(TICK_CLEAR, end), TICK_CLEAR);
  called.set(TICK_TWICE, end);
  const handler = Buffer.from(old);
  // adds r3, #1 of the counter becomes adds r3, #2
  check(handler.readUInt16LE(TICK_HANDLER + 28) === 0x3301, 'handler');
  handler[TICK_HANDLER + 28] = 2;
  let now = old;
  const told: string[] = [];
  for (const [name, image, perTick] of [
    ['as it was', old, 1], ['called function', called, 2], ['written back', old, 1], ['handler', handler, 2], ['written back again', old, 1],
  ] as const) {
    if (image !== now) await reflash(m, now, image);
    now = image;
    const { rate, skipped } = await tickRate(m);
    told.push(`${name} ${rate.toFixed(2)}`);
    check(near(rate, perTick), `${name}: a tick counts ${rate.toFixed(2)}`);
    check(skipped > 0 === (perTick === 1), `${name}: ${skipped} skipped`);
  }
  return told.join(', ');
}

/** Exception number of xPSR: 0 outside all handlers. */
const EXCEPTION = 0x1ff;

/**
 * Stops the machine where the function at TICK_CLEAR can be replaced.
 *
 * Only a handler calls it. A CPU that stands on its second insn, or returns
 * there, would go on in the middle of the branch and end in a HardFault.
 * tick_debugger did so once in 600 runs, and did in the Python version too when
 * it was stopped there on purpose. For tick_saved the gap is closed without
 * having been provoked.
 */
async function stopOutsideHandlers(m: Machine): Promise<void> {
  await m.until(async () => {
    const g = await GdbRemote.open(join(m.dir, 'gdb'), m.left(10));
    try {
      if (!((await g.reg('xpsr')) & EXCEPTION)) return true; // without a detach the machine stays stopped
      await g.call('D');
      return false;
    } finally {
      g.close();
    }
  }, 0.003);
  const { status } = await m.qmp('query-status') as { status: string };
  check(status === 'paused', `the machine is ${status}`);
}

/** A debugger writes the flash past its registers, in the running board. */
async function debuggerWrites(m: Machine): Promise<string> {
  await countsOnce(m);
  await m.until(() => m.stopped(async (g) => {
    if ((await g.reg('xpsr')) & EXCEPTION) return false; // see stopOutsideHandlers()
    await poke(g, FLASH + imageEnd(), TICK_TWICE);
    await poke(g, FLASH + TICK_CLEAR, branch(TICK_CLEAR, imageEnd()));
    return true;
  }), 0.003);
  const { rate, skipped } = await tickRate(m);
  check(near(rate, 2) && !skipped, `counts ${rate.toFixed(2)}, ${skipped} skipped`);
  return `a tick counts ${rate.toFixed(2)} with the new function`;
}

/** With SEVONPEND each tick that becomes pending wakes the CPU: none is charged. */
async function sevonpend(m: Machine): Promise<string> {
  await m.identify();
  const skipped: number[] = [];
  for (const scr of [0, 1 << 4, 0]) {
    await m.stopped((g) => poke(g, 0xe000ed10, words(scr)));
    const got = await tickRate(m);
    check(near(got.rate, 1), `SCR 0x${scr.toString(16)}: a tick counts ${got.rate.toFixed(2)}`);
    skipped.push(got.skipped);
  }
  const [first, during, after] = skipped as [number, number, number];
  check(first > 0 && after > 0 && during === 0, `skipped ${skipped}`);
  return `skipped ${first}, with SEVONPEND ${during}, then ${after}`;
}

/** Erases and programs a page as the guest does, without the lock after it. */
async function flashUnlocked(m: Machine, page: number, data: Uint8Array): Promise<void> {
  const bus = await m.qtest();
  for (const [reg, value] of [[0x04, 0x45670123], [0x04, 0xcdef89ab], [0x10, 2], [0x14, FLASH + page], [0x10, 0x42], [0x10, 1]] as const) {
    await bus.write(0x40022000 + reg, words(value));
  }
  await bus.write(FLASH + page, data);
}

/**
 * A save between a flash write and its lock, loaded by another QEMU.
 *
 * What the write has changed is not in the state. Until the lock and after it
 * a tick counts what the code in the flash says.
 */
async function saved(a: Machine, dir: string): Promise<string> {
  await countsOnce(a);
  const end = imageEnd();
  const page = Math.floor(TICK_CLEAR / PAGE) * PAGE;
  const was = filled(bytes(MAINBOARD).subarray(page, page + PAGE), PAGE);
  const changed = Buffer.from(was);
  changed.set(branch(TICK_CLEAR, end), TICK_CLEAR - page);
  const state = `file:${join(dir, 'state')}`;
  await stopOutsideHandlers(a);
  await flashUnlocked(a, end, TICK_TWICE);
  await flashUnlocked(a, page, changed);
  await a.qmp('migrate', { uri: state });
  await a.migrated();
  const other = join(dir, 'b');
  mkdirSync(other);
  const b = await withGdb(other, [...skipping(other, true), '-incoming', state]);
  try {
    await b.migrated();
    b.link.seq = a.link.seq;
    await b.qmp('cont');
    const loaded = await tickRate(b);
    check(near(loaded.rate, 2) && !loaded.skipped, `${loaded.rate.toFixed(2)}, ${loaded.skipped} skipped`);
    await stopOutsideHandlers(b);
    await flashUnlocked(b, page, was);
    await b.qmp('cont');
    const back = await tickRate(b);
    check(near(back.rate, 1), `written back: ${back.rate.toFixed(2)}`);
    // The handler may be translated without the hook now: then all ticks run.
    await (await b.qtest()).write(0x40022010, words(0x80));
    const locked = await tickRate(b);
    check(near(locked.rate, 1), `locked: ${locked.rate.toFixed(2)}`);
  } finally {
    await b.close();
  }
  return 'a tick counts 2 after the load, 1 when written back';
}

// charge.S beside this file, assembled.
const CHARGE = Buffer.from(
  '00200020bf000008bd000008bd000008bd000008bd000008bd000008'
  + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
  + 'bd0000082b010008bd000008bd000008bd000008bd000008bd000008'
  + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
  + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
  + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
  + 'bd000008bd000008bd000008bd0000085d010008fee772b61e4d0020'
  + 'a86028616861a8611c49042008601c491c4808601c494ff000400860'
  + '1b494ff0804008601a494f20c8620120c860194a40f23f6353600023'
  + '93600723136040f6c413013bfdd1086062b649f640400138fdd172b6'
  + 'ff232b7200f009f895f90830002bf9d1f0e7044800210172704762b6'
  + '00bf72b670470000000200201c10024008ed00e00000000820ed00e0'
  + '00e100e00008004010e000e008b51248012100f027f800b908bd0121'
  + '0e4800f02df80e4a0e49136801338b4204d81360bde8084000f028b8'
  + '00000000000000000000000000000000000000000000000000000000'
  + '000000000008004010020020ffffff7f0369828913ea010092b203d0'
  + '0a4214bf01200020704700bf036923ea01010161704700bf0a4b1b78'
  + '3bb10a4a0a49136801338b4288bf094b1360094b09491a6801321a60'
  + '1a688a4284bf00221a6070470c02002014020020ffffff7f00000000'
  + '18020020ffffff7f', 'hex');

const TICK_CODE = CHARGE.subarray(0x15c);

// charge.S with RELOCK: what lies before the tick.
const RELOCK = Buffer.concat([filled(Buffer.from(
  '00200020bf000008bd000008bd000008bd000008bd000008bd000008'
  + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
  + 'bd00000849010008bd000008bd000008bd000008bd000008bd000008'
  + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
  + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
  + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
  + 'bd000008bd000008bd000008bd00000801100008fee772b6254d0020'
  + 'a86028616861a861e86128626862224901220a602149042008602149'
  + '2148086021494ff00040086020494ff0804008601f494f20c8620120'
  + 'c8601e4a40f23f635360002393600723136040f6c413013bfdd10860'
  + '62b6686a08b100f040f849f640400138fdd1686a6d6208b100f044f8'
  + '72b6ff232b7200f009f895f90830002bf9d1e7e70348002101727047'
  + '62b600bf72b6704700020020001000e01c10024008ed00e000000008'
  + '20ed00e000e100e00008004010e000e01b4800682b6a00eb7310eb69'
  + 'b3f57a7f38bf28627047174c17486060174860604ff00821704700b5'
  + 'fff7f5ff0220206161614220206180202061fff7e1ff00bd00b5fff7'
  + 'e8ff012020610d4a5ff0300352f8040b41f8040b013bf9d180202061'
  + 'fff7ceffb3f57a7f3cbf0133eb6100bd041000e00020024023016745'
  + 'ab89efcd00100008', 'hex'), 4096, 0), TICK_CODE]);

// mask.S beside this file, assembled: before the nops, the nops, after them.
const MASK = Buffer.concat([filled(Buffer.concat([
  Buffer.from(
    '00200020c9000008bd000008bd000008bd000008bd000008bd000008'
    + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
    + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
    + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
    + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
    + 'bd000008bd000008bd000008bd000008bd000008bd000008bd000008'
    + 'bd000008bd000008bd000008bf00000801040008fee7634800210161'
    + '72b6704772b6614d0020e86028616861a861e8615e49062008605e49'
    + '5e4808605e49802008705e494ff0c0400860564c1f20e0620120e060'
    + '5a494f20c8620120c86008600026584801684900fcd5af69564aa2eb'
    + '460240f2ad7309202060013bfdd11047', 'hex'),
  Buffer.from('00bf'.repeat(128), 'hex'),
  Buffer.from(
    '62b6a96962b6c91b104a915540f6b833013bfdd172b60136802e7ff4'
    + '62af0120e861fee700040040000200201c10024008ed00e000000008'
    + '1ee400e000e100e00008004000e200e02902000800040020', 'hex'),
]), 1024, 0), TICK_CODE]);

/** Memory of the first CPU, read while it runs. */
async function memory(m: Machine, dir: string, addr: number, size: number): Promise<Buffer> {
  const file = join(dir, 'memory');
  await m.qmp('memsave', { val: addr, size, filename: file });
  return readFileSync(file);
}

function maskBoard(dir: string, on = true): Promise<Machine> {
  mkdirSync(dir, { recursive: true });
  const code = join(dir, 'mask');
  writeFileSync(code, filled(MASK, MASK.length + 256, 0));
  const args = ['-kernel', code, ...skipping(dir, on), '-icount', 'shift=0,sleep=on,catchup=on'];
  return Machine.open(dir, 'ad5m-mainboard', args, { log: false });
}

/** The ticks of each round of mask.S. */
async function maskTicks(m: Machine, dir: string): Promise<number[]> {
  let data: Buffer = Buffer.alloc(0);
  await m.until(async () => {
    data = await memory(m, dir, 0x2000021c, 484 + 128); // [0]: 1 at the end, [484]: RESULT
    return data[0] === 1;
  }, 0.02);
  return [...data.subarray(484)];
}

/**
 * An interrupt before the first insn of the handler masks the next ticks.
 *
 * TIM3 is due one insn later in each round, seen from the insn that unmasks.
 */
async function masked(m: Machine, dir: string): Promise<string> {
  const ticks = await maskTicks(m, dir);
  const skipped = await m.counter('ticks-skipped');
  check(skipped > 100, `${skipped} ticks charged`);
  const other = join(dir, 'off');
  const off = await maskBoard(other, false);
  let want: number[];
  try {
    want = await maskTicks(off, other);
  } finally {
    await off.close();
  }
  check(Buffer.from(ticks).equals(Buffer.from(want)), `ticks ${ticks}, ${want} with every tick executed`);
  // A step from one tick to none: TIM3 came between, or the test shows nothing.
  check(want.some((n, i) => n === 1 && want[i + 1] === 0), `TIM3 never came just before a tick: ${want}`);
  return `${want.filter((n) => n === 0).length} rounds without a tick, ${skipped} ticks charged`;
}

/** charge.S on both boards. Without input from the host each run is the same. */
function bookingBoard(dir: string, on = true, image = CHARGE): Promise<Machine> {
  mkdirSync(dir, { recursive: true });
  const [code, none] = [join(dir, 'charge'), join(dir, 'none')];
  writeFileSync(code, filled(image, image.length + 256, 0));
  writeFileSync(none, new Uint8Array(16)); // the eboard has no application
  const args = ['-bios', code, '-kernel', code, ...IDLE_SKIP, ...skipping(dir, on), '-icount', 'shift=0,sleep=on,catchup=on'];
  return Machine.open(dir, `ad5m-mcus,eboard-app=${none}`, args, { ports: 8, log: false, soc: 'mainboard' });
}

type Leads = readonly [mainboard: number, eboard: number];

/** Less than the 45 insns of a tick apart: that much depends on the stop. */
const close = (a: Leads, b: Leads): boolean => a.every((x, i) => Math.abs(x - b[i]!) < 45);

/** The leads of the CPUs of both boards, as most saves have them. */
async function usualLeads(m: Machine, dir: string): Promise<Leads> {
  const seen: Leads[] = [];
  const name = 'tcg-rr-position';
  for (let i = 0; i < 15; i++) {
    const state = join(dir, `state${i}`);
    await m.qmp('stop');
    await m.qmp('migrate', { uri: `file:${state}` });
    await m.migrated();
    // Name, instance, version, index of the next CPU, leads of the CPUs
    const data = readFileSync(state);
    const at = data.indexOf(name) + name.length + 12;
    seen.push([Number(data.readBigInt64BE(at)), Number(data.readBigInt64BE(at + 8))]);
    rmSync(state);
    await m.qmp('cont');
    await Bun.sleep(10);
  }
  const like = (x: Leads): number => seen.filter((y) => close(x, y)).length;
  return seen.reduce((best, x) => (like(x) > like(best) ? x : best));
}

/**
 * Charged ticks do not move the place where QEMU books what has run.
 *
 * After a burst charge.S runs more than 65535 insns, so that the counter is
 * refilled before the idle loop. The lead that a CPU gets there decides which
 * board runs first later, and tells where the refill was.
 */
async function booking(m: Machine, dir: string): Promise<string> {
  const leads = await usualLeads(m, dir);
  const skipped = await m.counter('ticks-skipped');
  check(skipped > 1000, `${skipped} ticks charged`);
  const other = join(dir, 'off');
  const off = await bookingBoard(other, false);
  let want: Leads;
  try {
    want = await usualLeads(off, other);
    check((await off.counter('ticks-skipped')) === 0, 'ticks charged with tick-skip=off');
  } finally {
    await off.close();
  }
  check(close(leads, want), `leads ${leads}, ${want} with every tick executed`);
  return `${skipped} ticks charged, leads ${leads}, ${want} without`;
}

/** The sum of the times after 1000 rounds of RELOCK, on the first board. */
async function relockSum(m: Machine, dir: string): Promise<number> {
  let data: Buffer = Buffer.alloc(0);
  await m.until(async () => {
    data = await memory(m, dir, 0x2000021c, 8); // rounds, sum
    return data.readUInt32LE(0) === 1000;
  }, 0.05);
  return data.readUInt32LE(4);
}

/** A flash lock, after which QEMU looks for the handler, ends no slice. */
async function relock(m: Machine, dir: string): Promise<string> {
  const times = await relockSum(m, dir);
  const skipped = await m.counter('ticks-skipped');
  check(skipped > 1000, `${skipped} ticks charged`);
  const other = join(dir, 'off');
  const off = await bookingBoard(other, false, RELOCK);
  let want: number;
  try {
    want = await relockSum(off, other);
  } finally {
    await off.close();
  }
  check(times === want, `times 0x${times.toString(16)}, 0x${want.toString(16)} with every tick executed`);
  return `times 0x${times.toString(16)} on both, ${skipped} ticks charged`;
}

const skipping = (dir: string, on: boolean): string[] => [...burst(200), '-global', `n32g455-soc.tick-skip=${on ? 'on' : 'off'}`, ...qmpAt(dir)];
const withGdb = (dir: string, extra: readonly string[]): Promise<Machine> => mainboard(dir, [...gdbAt(dir), ...extra], { log: false });
const charged = (dir: string): Promise<Machine> => withGdb(dir, skipping(dir, true));

export const TICKS: Record<string, Case> = {
  tick: { start: (dir) => withGdb(dir, burst(0)), body: (m) => tick(m, 0) },
  tick_burst: { start: (dir) => withGdb(dir, burst(200)), body: (m) => tick(m, 200) },
  tick_skip: { start: (dir) => mainboard(dir, skipping(dir, true)), body: (m) => tickSkip(m, true) },
  eboard_tick_skip: { start: (dir) => eboard(dir, skipping(dir, true)), body: booted((m) => tickSkip(m, true)) },
  tick_new_code: { start: charged, body: newCode },
  tick_debugger: { start: charged, body: debuggerWrites },
  tick_booking: { start: (dir) => bookingBoard(dir), body: booking },
  tick_relock: { start: (dir) => bookingBoard(dir, true, RELOCK), body: relock },
  tick_masked: { start: (dir) => maskBoard(dir), body: masked },
  tick_sevonpend: { start: charged, body: sevonpend },
  tick_saved: { start: charged, body: saved },
  tick_skip_off: { start: (dir) => mainboard(dir, skipping(dir, false)), body: (m) => tickSkip(m, false) },
  eboard_tick_burst: { start: (dir) => eboard(dir, [...gdbAt(dir), ...burst(200)]), body: booted(eboardBurst) },
  // Without align an idle machine runs ahead and fills the unread link.
  tick_one_shot: { start: (dir) => withGdb(dir, [...burst(200), '-icount', 'shift=1,sleep=on,align=on']), body: oneShot },
};
