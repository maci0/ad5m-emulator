// With -icount catchup=on neither the host nor a save nor a pause may show.
//
// Small guests without inputs run twice under different conditions and must end
// alike. Needs a C compiler. Skipped without the emulator (AD5M_QEMU). Three
// cases, both of the TLB and the save, need a QEMU with the loader device, as
// build-native.sh makes it; the release build has none, so they are expected to
// skip there.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { lead, NONSECURE, PAUSE, SAVE, TLB } from './guests.ts';
import { available, Bench, Machine, wait, withLoader } from './machine.ts';

// Two boards of lead.S: the clocks of a period less one, and the ticks
const PERIOD = 79999;
const TICKS = 30;
const BOARDS = ['mainboard', 'eboard'] as const;

const LIMIT_MS = 300_000;

let bench: Bench;
beforeEach(() => {
  bench = new Bench();
});
afterEach(() => bench.end());
const it = (name: string, run: () => Promise<void>): void => test.skipIf(!available)(name, run, LIMIT_MS);

/** A library for LD_PRELOAD. */
function library(source: string): string {
  const out = join(bench.dir, `${source}.so`);
  const { exitCode, stderr } = Bun.spawnSync([process.env.CC ?? 'cc', '-shared', '-fPIC', '-O2', '-o', out, join(import.meta.dir, source)], { timeout: 60_000 });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return out;
}

/**
 * Both boards with lead.S, and a core that keeps them from being alone.
 *
 * The program of the eboard is in the place of its bootloader.
 */
function boards(name: string, [mainboard, eboard]: readonly [Buffer, Buffer], ...args: string[]): Promise<Machine> {
  return Machine.start(bench, name, [
    '-kernel', bench.file('mainboard', mainboard), '-bios', bench.file('eboard', eboard), '-global', 'n32g455-soc.idle-skip=on', ...args,
  ], `ad5m-mcus,busy-cores=1,eboard-app=${bench.file('none', new Uint8Array(64))}`);
}

/** That both boards of lead.S have had. */
const ticks = async (machine: Machine): Promise<number> => Math.min((await machine.words('mainboard', 0x20000000, 1))[0]!, (await machine.words('eboard', 0x20000000, 1))[0]!);

/** By how many clocks each tick of lead.S was late. */
async function late(machine: Machine): Promise<Record<string, number[]>> {
  await wait('the ticks', async () => (await ticks(machine)) === TICKS);
  const out: Record<string, number[]> = {};
  for (const board of BOARDS) out[board] = (await machine.words(board, 0x20000200, TICKS)).map((left) => PERIOD - left);
  return out;
}

// The clock of the host stands still, and jumps by a second at each look. Linux
// runs in the non-secure state, with a TLB of at least 4096 entries: see tlb.S.
for (const [state, guest, letter] of [['secure', TLB, 'E'], ['non-secure', Buffer.concat([NONSECURE, TLB]), 'K']] as const) {
  withLoader(`the clock of the host does not show, ${state}`, async () => {
    const env = { LD_PRELOAD: library('hostclock.c') };
    const load = bench.loader('tlb', guest);
    const runs = [await bench.start('step0', load, { ...env, HOST_STEP: '0' }), await bench.start('step1', load, { ...env, HOST_STEP: '1' })];
    await wait('both answers', () => runs.every((run) => run.text() !== ''));
    expect(runs.map((run) => run.text())).toEqual([letter, letter]);
  }, LIMIT_MS);
}

withLoader('a save', async () => {
  const load = bench.loader('save', SAVE);
  const whole = await bench.start('whole', load);
  const first = await bench.start('first', load);
  await wait('the dot', () => first.text() === '.');
  await first.qmp.call('stop');
  expect(first.text(), 'saved too late').toBe('.');
  const second = await bench.start('second', ['-incoming', await first.save(join(bench.dir, 'state'))]);
  await second.loaded();
  await second.qmp.call('cont');
  await wait('both answers', () => whole.text().length === 2 && second.text() !== '');
  expect(second.text(), 'saved and loaded, not saved').toBe(whole.text().slice(1));
}, LIMIT_MS);

it('pauses that come when the vCPU thread has just given up the lock', async () => {
  const guest = ['-kernel', bench.file('pause', PAUSE)];
  const whole = await bench.start('whole', guest);
  const paused = await bench.start('paused', guest, { LD_PRELOAD: library('slowunlock.c'), UNLOCK_US: '60' });
  let count = 0;
  for (; paused.text().length < 9 && count < 1500; count++) {
    await paused.qmp.call('stop');
    await paused.qmp.call('cont');
  }
  await wait('both checksums', () => [whole, paused].every((run) => run.text().length === 9));
  expect(paused.text(), `${count} pauses`).toBe(whole.text());
  expect(count).toBeGreaterThan(100);
});

it('a full code buffer is emptied between the last look at the clock and the idle loop', async () => {
  // ldr r1, [r4]
  const guest = [lead(PERIOD, 100, 10, TICKS, Buffer.alloc(60000, '2168', 'hex')), lead(PERIOD, 5000, 14500, TICKS)] as const;
  const large = await boards('buffer64', guest, '-accel', 'tcg,tb-size=64');
  const small = await boards('buffer1', guest, '-accel', 'tcg,tb-size=1');
  const want = await late(large);
  const got = await late(small);
  const jit = ((await small.qmp.call('x-query-jit')) as { 'human-readable-text': string })['human-readable-text'];
  expect(Number(/^TB flush count\s+(\d+)/m.exec(jit)?.[1]), 'the buffer was not full').toBeGreaterThan(TICKS);
  expect(got).toEqual(want);
});

// A device is read where the 16 bit counter of insns runs out. A machine that
// has not run it yet has the insns around it in one block.
for (const after of [4120, 4150, 4180]) {
  it(`the first access after a load, ${after}`, async () => {
    const nops = Buffer.alloc(400, '00bf', 'hex');
    // ldr r3, [r7]
    const guest = [lead(PERIOD, 36640, 5, TICKS, Buffer.concat([nops, Buffer.from('3b68', 'hex'), nops])), lead(PERIOD, 200, after, TICKS)] as const;
    const whole = await boards('whole', guest);
    await wait('some ticks', async () => (await ticks(whole)) >= 8);
    const state = await whole.save(join(bench.dir, 'state'));
    expect(await ticks(whole), 'saved too late').toBeLessThan(TICKS - 4);
    const loaded = await boards('loaded', guest, '-incoming', state);
    await loaded.loaded();
    await whole.qmp.call('cont');
    await loaded.qmp.call('cont');
    expect(await late(loaded)).toEqual(await late(whole));
  });
}
