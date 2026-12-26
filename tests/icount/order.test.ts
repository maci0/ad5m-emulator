// The order of the CPUs, and who hears an SEV.
//
// Two Cortex-A7 cores watch each other while one of them invalidates the TLBs
// of both or sends an event. With -icount catchup=on neither the host nor a
// save nor a pause nor a full code buffer may show in what they see. Needs a C
// compiler. Skipped without the emulator (AD5M_QEMU). The case of a controller
// needs a QEMU with the loader device, as build-native.sh makes it.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { KINDS, order, SEV, TGE, WFE } from './guests.ts';
import { available, Bench, library, Machine, wait, withLoader } from './machine.ts';

const LIMIT_MS = 120_000;
const PASSES = 100;
// Of order.S
const DATA = 0x42000000;
const MOVED = DATA + 0x400;

let bench: Bench;
beforeEach(() => {
  bench = new Bench();
});
afterEach(() => bench.end());
const it = (name: string, run: () => Promise<void>): void => test.skipIf(!available)(name, run, LIMIT_MS);

/** ldr r2, [r5], 128 KiB of it: its translation does not fit in a buffer of 1 MiB. */
const WORK = Buffer.alloc(0x20000, '002095e5', 'hex');

type Kind = keyof typeof KINDS;
const kernel = (kind: Kind): string[] => ['-kernel', bench.file(`${kind}.bin`, order(kind, WORK))];

interface Seen { looks: number[]; moved: number[] }

/** What CPU 0 saw, when it is through. */
async function seen(machine: Machine): Promise<Seen> {
  await wait('the end of the passes', () => machine.text().endsWith('!'));
  return { looks: await machine.words('cpu[0]', DATA, PASSES), moved: await machine.words('cpu[0]', MOVED, PASSES) };
}

for (const kind of Object.keys(KINDS) as Kind[]) {
  it(`${kind}: the clock of the host does not show`, async () => {
    const env = { LD_PRELOAD: library(bench, 'hostclock.c') };
    const guest = kernel(kind);
    const runs = [await bench.start('step0', guest, { ...env, HOST_STEP: '0' }), await bench.start('step1', guest, { ...env, HOST_STEP: '1' })];
    const [still, fast] = await Promise.all(runs.map(seen));
    expect(fast).toEqual(still!);
  });

  it(`${kind}: a save and a load do not show`, async () => {
    const guest = kernel(kind);
    const whole = await bench.start('whole', guest);
    const first = await bench.start('first', guest);
    await wait('some passes', async () => (await first.words('cpu[0]', DATA + 4 * 20, 1))[0] !== 0);
    const state = await first.save(join(bench.dir, 'state'));
    expect(first.text(), 'saved too late').toBe('.');
    const second = await bench.start('second', [...guest, '-incoming', state]);
    await second.loaded();
    await second.qmp.call('cont');
    const [want, got] = await Promise.all([seen(whole), seen(second)]);
    expect(got).toEqual(want);
  });

  it(`${kind}: pauses do not show`, async () => {
    const guest = kernel(kind);
    const whole = await bench.start('whole', guest);
    const paused = await bench.start('paused', guest, { LD_PRELOAD: library(bench, 'slowunlock.c'), UNLOCK_US: '60' });
    let count = 0;
    for (; !paused.text().endsWith('!') && count < 1500; count++) {
      await paused.qmp.call('stop');
      await paused.qmp.call('cont');
    }
    const [want, got] = await Promise.all([seen(whole), seen(paused)]);
    expect(got, `${count} pauses`).toEqual(want);
    expect(count).toBeGreaterThan(20);
  });

  it(`${kind}: a full code buffer does not show`, async () => {
    const guest = kernel(kind);
    const large = await bench.start('buffer64', [...guest, '-accel', 'tcg,tb-size=64']);
    const small = await bench.start('buffer1', [...guest, '-accel', 'tcg,tb-size=1']);
    const [want, got] = await Promise.all([seen(large), seen(small)]);
    const jit = ((await small.qmp.call('x-query-jit')) as { 'human-readable-text': string })['human-readable-text'];
    expect(Number(/^TB flush count\s+(\d+)/m.exec(jit)?.[1]), 'the buffer was not full').toBeGreaterThan(PASSES / 2);
    expect(got).toEqual(want);
  });
}

// Up to v1.2.0 both end the slice of the core. An architecture may let it go
// on. A build that does is no fault, but its runs take another course than
// recordings of older builds: say so in docs/wasm.md, then change this.
for (const kind of ['TLBI', 'SEV'] as const) {
  it(`${kind}: the other core runs next, as in v1.2.0`, async () => {
    const { moved } = await seen(await bench.start('run', kernel(kind)));
    expect(moved.filter((n) => n === 0), 'passes in which the other core did not run').toEqual([]);
  });
}

it('a core in WFE runs next after an SEV, also in a loaded machine', async () => {
  const guest = kernel('WFE');
  const first = await bench.start('first', guest);
  await wait('some passes', async () => (await first.words('cpu[0]', DATA + 4 * 20, 1))[0] !== 0);
  const state = await first.save(join(bench.dir, 'state'));
  const second = await bench.start('second', [...guest, '-incoming', state]);
  await second.loaded();
  await Promise.all([first, second].map((machine) => machine.qmp.call('cont')));
  for (const machine of [first, second]) {
    const { looks, moved } = await seen(machine);
    expect(moved.filter((n) => n === 0), 'SEVs that did not wake it').toEqual([]);
    // Nothing else wakes it: each look is the sum of the movements before it.
    expect(looks.slice(1)).toEqual(looks.slice(1).map((_, i) => looks[i]! + moved[i]!));
  }
});

withLoader('an SEV of a Cortex-A7 core does not wake a controller from WFE', async () => {
  const board = bench.file('wfe', WFE);
  const machine = await Machine.start(bench, 'boards', [
    '-kernel', board, '-bios', board, '-device', `loader,file=${bench.file('sev', SEV)},addr=0x100,cpu-num=0,force-raw=on`,
  ], `ad5m-mcus,busy-cores=1,eboard-app=${bench.file('none', new Uint8Array(64))}`);
  const cores = (await machine.qmp.call('query-cpus-fast')) as { 'cpu-index': number; 'qom-path': string }[];
  const path = cores.find((core) => core['cpu-index'] === 0)!['qom-path'];
  // sev.S has one in 40,000 instructions.
  await wait('1000 SEVs', async () => Number(await machine.qmp.call('qom-get', { path, property: 'icount-total' })) > 41_000_000);
  for (const name of ['mainboard', 'eboard']) {
    const [left, own] = await machine.words(name, 0x20000000, 2);
    expect(own, `${name}: its own SEV`).toBe(1);
    expect(left, `${name}: times it left WFE`).toBe(0);
  }
}, LIMIT_MS);

it('HCR.TGE: a pending interrupt is taken from User mode with CPSR.I set', async () => {
  const machine = await bench.start('tge', ['-kernel', bench.file('tge', TGE)]);
  await wait('the answer', () => machine.text() !== '');
  expect(machine.text()).toBe('T');
});
