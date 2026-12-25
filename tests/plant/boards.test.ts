// The twin region of the two boards, and the machine saved, switched off and
// loaded. Skipped without the emulator (AD5M_QEMU) or the controller images
// (MCU_IMAGES).
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Ad5mFault, Ad5mInput } from '../../web/src/twin/layout.gen.ts';
import { type Child, stop } from '../lib/child.ts';
import { GdbRemote } from '../lib/gdb.ts';
import { ROOT } from '../lib/paths.ts';
import type { Qmp } from '../lib/qmp.ts';
import { discard, temporary } from '../lib/temporary.ts';
import type { Twin } from '../lib/twin.ts';
import { until } from '../lib/wait.ts';
import { available, boards, type Boards } from './boards.ts';

const ICOUNT = ['-icount', 'shift=3,sleep=on'];

let dir: string;
let running: Child[] = [];
beforeEach(() => {
  mkdirSync(join(ROOT, '.scratch'), { recursive: true });
  dir = temporary('boards', join(ROOT, '.scratch'));
});
afterEach(async () => {
  await Promise.all(running.map((qemu) => stop(qemu)));
  running = [];
  discard(dir);
});
const open = (name: string, ...extra: string[]): Promise<Boards> => boards(dir, name, (qemu) => running.push(qemu), ...extra);

const migrated = (qmp: Qmp): Promise<boolean> =>
  until('end of the migration', async () => {
    const { status } = (await qmp.call('query-migrate')) as { status?: string };
    if (status === 'failed') throw new Error(JSON.stringify(await qmp.call('query-migrate')));
    return status === 'completed';
  }, 10, 0.1);
const save = async (qmp: Qmp, name: string): Promise<void> => {
  await qmp.call('migrate', { uri: `file:${dir}/${name}` });
  await migrated(qmp);
};
const load = async (name: string, state: string): Promise<Boards> => {
  const machine = await open(name, ...ICOUNT, '-incoming', `file:${dir}/${state}`, '-S');
  await migrated(machine.qmp);
  await machine.qmp.call('cont');
  return machine;
};
const off = async (twin: Twin): Promise<boolean> => ((await twin.state()).inputs & Ad5mInput.AD5M_IN_SWITCHED_OFF) !== 0;

for (const [name, extra] of [['wall-clock time', []], ['-icount', ICOUNT]] as const) {
  test.skipIf(!available)(`the twin region takes commands while the machine runs and while it stands, ${name}`, async () => {
    const { twin, qmp } = await open('a', ...extra);
    expect(twin.head).toMatchObject({ abi: 1, region_size: 8 << 20 });
    const a = twin.vtime();
    await Bun.sleep(1000);
    expect(twin.vtime() - a).toBeGreaterThan(100_000_000);
    await twin.command('NOP');
    await twin.command('TOUCH', [10, 20, 1]);
    await twin.command('TOUCH', [10, 20, 0]);
    await qmp.call('stop');
    const stopped = twin.vtime();
    await Bun.sleep(100);
    expect(twin.vtime()).toBe(stopped);
    await twin.command('NOP');
    // The command publishes the time of the stop, which can be later than the state before it.
    await Bun.sleep(100);
    const before = twin.vtime();
    await qmp.call('cont');
    await Bun.sleep(100);
    expect(twin.vtime()).toBeGreaterThan(before);
  }, 30_000);
}

test.skipIf(!available)('a saved machine goes on in a new process', async () => {
  const first = await open('a', ...ICOUNT);
  await Bun.sleep(2000);
  await first.twin.command('INPUT', [Ad5mInput.AD5M_IN_FILAMENT, 0]);
  await first.twin.command('AMBIENT', [], [40]);
  await first.twin.command('FAULT', [Ad5mFault.AD5M_FAULT_NOZZLE_CLOG, 1]);
  await Bun.sleep(1000);
  await first.qmp.call('stop');
  const a = await first.twin.state();
  await save(first.qmp, 'state');
  const second = await load('b', 'state');
  await Bun.sleep(500);
  await second.qmp.call('stop');
  const b = await second.twin.state();
  for (const k of ['pos_x', 'pos_y', 'pos_z', 'temp_hotend', 'temp_bed', 'inputs', 'faults'] as const) expect(Math.abs(b[k] - a[k]), k).toBeLessThan(0.05);
  expect(b.vtime_ns).toBeGreaterThan(a.vtime_ns);
  expect(Math.abs(b.temp_ambient - 40)).toBeLessThan(1e-6);
}, 60_000);

// PC14 of the mainboard low cuts the supply. It stays cut in a printer that was
// saved so, and the mains switch starts that one.
test.skipIf(!available)('a printer that switched itself off stays off when saved and loaded', async () => {
  const first = await open('c', ...ICOUNT, '-gdb', `unix:${dir}/gdb,server=on,wait=off`);
  await Bun.sleep(1000);
  const gdb = await GdbRemote.open(join(dir, 'gdb'), 20);
  // RCC_APB2ENR: the clock of the port. GPIOC_CRH: PC14 is an output, and its data bit is 0.
  for (const [address, value] of [[0x40021018, 0xffff], [0x40011004, 0x43444444]] as const) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    expect(await gdb.call(`M${address.toString(16)},4:${bytes.toString('hex')}`)).toBe('OK');
  }
  await gdb.call('D');
  gdb.close();
  await until('switched off', () => off(first.twin), 20, 0.02);
  const cut = await first.twin.state();
  await Bun.sleep(1000);
  await first.qmp.call('stop');
  const a = await first.twin.state();
  expect(a.uart_head, 'a board still sends').toBe(cut.uart_head);
  expect(a.vtime_ns, 'the clock').toBeGreaterThan(cut.vtime_ns);
  await save(first.qmp, 'off');
  const second = await load('d', 'off');
  await Bun.sleep(1000);
  const b = await second.twin.state();
  expect(await off(second.twin)).toBe(true);
  expect(b.uart_head, 'a board runs after the load').toBe(0);
  expect(b.vtime_ns, 'the clock after the load').toBeGreaterThan(a.vtime_ns);
  await second.twin.command('RESET');
  await until('switched on', async () => !(await off(second.twin)), 20, 0.02);
  await until('a board that starts', async () => (await second.twin.state()).uart_head > 0, 20);
}, 90_000);
