// Register-level checks of the mainboard controller and the plant.
//
// qtest drives the bus of the mainboard; no guest code runs. AD5M_QEMU and
// MCU_IMAGES are in tests/lib/paths.ts; without them the tests are skipped.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { type Child, mustRun, stop } from '../lib/child.ts';
import { Connection } from '../lib/connection.ts';
import { ROOT } from '../lib/paths.ts';
import { QtestLink } from '../lib/qtest.ts';
import { Random } from '../lib/random.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { until } from '../lib/wait.ts';
import { available, boards, type Boards } from '../plant/boards.ts';

const PORTB = 0x40010c00;
const [PL_CFG, POD] = [0x00, 0x0c];
const TIM4 = 0x40000800;
const UART5 = 0x40005000; // load cell board
const [STS, DAT, BRCF, UCTRL1] = [0x00, 0x04, 0x08, 0x0c];
const [CTRL1, TIM_STS, CCMOD1, CCEN, CNT, PSC, AR, CCDAT2] = [0x00, 0x10, 0x18, 0x20, 0x24, 0x28, 0x2c, 0x38];
const RCC = 0x40021000;
const SECOND = 1_000_000_000;
const SEED = 1;

/** Both controllers under qtest; virtual time moves only on request. */
interface Board extends Boards { bus: QtestLink }

let dir: string;
let children: Child[];
let links: { close(): void }[];

beforeEach(() => {
  dir = temporary('registers');
  children = [];
  links = [];
});

afterEach(async () => {
  for (const link of links) link.close();
  await Promise.all(children.map((child) => stop(child, 30)));
  discard(dir);
});

async function open(name: string, ...extra: string[]): Promise<Board> {
  const socket = join(dir, `${name}.qtest`);
  let qemu: Child | undefined;
  const started = (child: Child): void => {
    children.push(child);
    qemu = child;
  };
  const machine = await boards(dir, name, started, '-accel', 'qtest', '-qtest-log', 'none', '-qtest', `unix:${socket},server=on,wait=off`, ...extra);
  const bus = new QtestLink(await Connection.open(socket, 30, 20, mustRun(qemu!)));
  links.push(machine.qmp, bus);
  return { ...machine, bus };
}

const migrated = (b: Board): Promise<unknown> => until('migration', async () => {
  const got = await b.qmp.call('query-migrate') as { status?: string };
  if (got.status === 'failed') throw new Error(JSON.stringify(got));
  return got.status === 'completed';
}, 10);

async function writes(b: Board, base: number, ...values: [reg: number, value: number][]): Promise<void> {
  for (const [reg, value] of values) await b.bus.w(base + reg, value);
}

async function fanIs(b: Board, want: number, seconds = 3): Promise<void> {
  await b.bus.step(seconds * SECOND);
  expect(Math.abs((await b.twin.state()).fan_pcb - want)).toBeLessThanOrEqual(0.01);
}

/** PB7 to TIM4 channel 2 with a duty of 3/4. */
async function pcbFanOn(b: Board): Promise<void> {
  await b.bus.w(PORTB + PL_CFG, 0xb4444444);
  await writes(b, TIM4, [PSC, 0], [AR, 999], [CCDAT2, 750], [CCMOD1, 0x6000], [CCEN, 0x10], [CTRL1, 1]);
  await fanIs(b, 0.75);
}

/** 9 x HSE of 12 MHz, APB1 / 2: TIM4 counts at 108 MHz. */
const fastClock = (b: Board): Promise<void> => writes(b, RCC, [4, (7 << 18) | (1 << 16) | (4 << 8) | 2], [0, (1 << 24) | (1 << 16) | 0x83]);

describe.skipIf(!available)('PWM', () => {
  test('a pin goes back to GPIO', async () => {
    const b = await open('a');
    await pcbFanOn(b);
    await b.bus.w(TIM4 + CTRL1, 0);
    await fanIs(b, 0);
    await writes(b, PORTB, [POD, 0x80], [PL_CFG, 0x34444444]);
    await fanIs(b, 1);
  }, 60_000);

  test('it is switched off after a load', async () => {
    const a = await open('a');
    await pcbFanOn(a);
    const state = `file:${join(dir, 'state')}`;
    await a.qmp.call('stop');
    await a.qmp.call('migrate', { uri: state });
    await migrated(a);
    const b = await open('b', '-incoming', state);
    await migrated(b);
    await b.qmp.call('cont');
    await fanIs(b, 0.75, 4); // the clock of qtest starts at 0 again
    await b.bus.w(TIM4 + CTRL1, 0);
    await fanIs(b, 0);
  }, 60_000);
});

describe.skipIf(!available)('counter of a timer', () => {
  // No whole number of nanoseconds per count, and the time stands still.
  test('the count is kept', async () => {
    const b = await open('a');
    await fastClock(b);
    await writes(b, TIM4, [AR, 999], [CTRL1, 1]);
    for (let n = 0; n < 20; n++) {
      await b.bus.w(TIM4 + CNT, n);
      expect(await b.bus.r(TIM4 + CNT)).toBe(n);
    }
    await b.bus.w(TIM4 + CNT, 500);
    for (let n = 0; n < 20; n++) await b.bus.w(TIM4 + PSC, 1 + (n % 2));
    expect(await b.bus.r(TIM4 + CNT)).toBe(500);
    await b.bus.step(1_000_000); // 36000 counts with a prescaler of 3
    await b.bus.w(TIM4 + CTRL1, 0);
    expect(await b.bus.r(TIM4 + CNT)).toBe(500);
  }, 60_000);

  // The flag against the plain formula, through changes in mid-period.
  test('the update flag comes on time', async () => {
    const b = await open('a');
    await fastClock(b);
    const random = new Random(SEED);
    let [psc, ar] = [0, 99];
    await writes(b, TIM4, [PSC, psc], [AR, ar], [CTRL1, 1], [CNT, 0], [TIM_STS, 0]);
    let [now, start, updates] = [0, 0, 0];
    let flag = false;
    const period = (): number => (psc + 1) * (ar + 1);
    /** Whole counts of the bus clock since `start`. */
    const passed = (): number => Math.floor(((now - start) * 27) / 250);
    /** ns that `n` counts of the bus clock take, rounded up. */
    const lasts = (n: number): number => Math.ceil((n * 250) / 27);
    const restart = (count: number): void => {
      start = now - lasts(count * (psc + 1));
      updates = 0;
    };
    for (let i = 0; i < 400; i++) {
      const due = start + lasts((updates + 1) * period());
      const ns = random.choice([due - now - 1, due - now, 1, 700, 3 * period() * 14]);
      if (ns > 0) {
        await b.bus.step(ns);
        now += ns;
      }
      const n = Math.floor(passed() / period());
      flag ||= n > updates;
      updates = Math.max(updates, n);
      expect(((await b.bus.r(TIM4 + TIM_STS)) & 1) === 1, `seed ${SEED}, step ${i}`).toBe(flag);
      const what = random.randrange(6);
      if (what < 3) {
        await b.bus.w(TIM4 + TIM_STS, 0);
        flag = false;
      } else if (what === 3) {
        const count = random.randrange(ar + 1);
        await b.bus.w(TIM4 + CNT, count);
        restart(count);
      } else {
        const value = random.randrange(1, 300);
        if (value === (what === 4 ? psc : ar)) continue;
        const count = Math.floor(passed() / (psc + 1)) % (ar + 1);
        await b.bus.w(TIM4 + (what === 4 ? PSC : AR), value);
        if (what === 4) psc = value;
        else ar = value;
        restart(count);
      }
    }
  }, 60_000);
});

/** Writes a request to the load cell byte by byte. Returns what came back. */
async function ask(b: Board, request: string): Promise<string> {
  await writes(b, UART5, [BRCF, 0x100], [UCTRL1, 0x200c]); // UEN, TXEN, RXEN
  let got = '';
  for (const byte of Buffer.from(request + '\0'.repeat(40))) {
    if (byte) await b.bus.w(UART5 + DAT, byte);
    await b.bus.step(1_000_000);
    if ((await b.bus.r(UART5 + STS)) & 0x20) got += String.fromCharCode(await b.bus.r(UART5 + DAT));
  }
  return got;
}

test.skipIf(!available)('a power cut drops half a request to the load cell', async () => {
  const b = await open('a');
  expect(await ask(b, 'H2 S0')).toBe('');
  await b.twin.command('RESET');
  await b.qmp.call('query-status');
  await b.bus.step(SECOND);
  expect(await ask(b, 'H7 S000000')).toContain('ok H7');
}, 60_000);
