// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import type { PickedDisk } from '../disk/recipe-disk';
import type { BackendStatus, TwinBackend, TwinSnapshot } from '../twin/backend';
import { Ad5mBootStage } from '../twin/layout.gen';
import { BrowserMachine, fromPowerOn, type Machine, type Made, unfit } from './machine';

const DISK: PickedDisk = { kind: 'blob', blob: new Blob() };

/** A machine whose state the test sets. */
function fake() {
  const calls: string[] = [];
  let status: BackendStatus = { phase: 'idle' };
  let snapshot: TwinSnapshot | null = null;
  let started = () => {};
  let print = (_: Uint8Array) => {};
  const machine = {
    status: () => status,
    snapshot: () => snapshot,
    start: () => new Promise<void>((done) => {
      status = { phase: 'loading', label: 'Loading QEMU', done: 1_400_000, total: 5_700_000 };
      started = done;
    }),
    onConsole: (fn: (bytes: Uint8Array) => void) => {
      print = fn;
      return () => {};
    },
    dispose: async () => void calls.push('dispose'),
    resume: () => void calls.push('resume'),
  } as unknown as Machine;
  const made: Made = {
    machine, restored: false, plastic: null,
    read: async () => {
      calls.push('read');
      return new Uint8Array(1);
    },
    keep: async () => {
      calls.push('keep');
      return 61;
    },
  };
  return {
    machine, made, calls,
    load: (done: number, total: number) => {
      status = { phase: 'loading', label: 'Loading QEMU', done, total };
    },
    print: (n: number, value: number) => print(new Uint8Array(n).fill(value)),
    run: (bootStage: number) => {
      status = { phase: 'running' };
      snapshot = { bootStage, vtimeNs: 1_500_000_000n, timeRatio: 0.25 } as TwinSnapshot;
      started();
    },
    fail: (message: string) => {
      status = { phase: 'error', message };
    },
  };
}

function page(make: (disk: PickedDisk, restore: boolean) => Promise<Made>) {
  const attached: TwinBackend[] = [];
  const reports: string[] = [];
  const time = { ms: 0 };
  const m = new BrowserMachine({ attachLive: (b) => void attached.push(b), report: (w) => void reports.push(w) }, { make, build: async () => 'b1' }, () => time.ms);
  /** Half a second later the machine is looked at once. */
  const look = () => {
    time.ms += 500;
    jest.advanceTimersByTime(500);
  };
  return { m, attached, reports, look };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const reached = (m: BrowserMachine) => m.progress()!.steps.map((s) => s.at);

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

test('the page shows the machine at its first picture and follows it until Klipper has the boards', async () => {
  const f = fake();
  const { m, attached, look } = page(async () => f.made);
  void m.start(DISK);
  await settle();
  look();
  expect(m.progress()).toMatchObject({ doing: 'Loading QEMU, 1.4 of 5.7 MB', waited: 0.5, own: null, shown: false, done: false });
  // Compressed on the way: the total is not known.
  f.load(2_000_000, 2_000_000);
  look();
  expect(m.progress()).toMatchObject({ doing: 'Loading QEMU, 2.0 MB' });
  f.run(Ad5mBootStage.AD5M_STAGE_KERNEL);
  look();
  expect(m.progress()).toMatchObject({ doing: 'Kernel', own: { time: 1.5, speed: 0.25 }, shown: false });
  expect(reached(m)).toEqual([1.5, null, null, null]);
  expect(attached).toHaveLength(0);
  // The stage between them passed unseen.
  f.run(Ad5mBootStage.AD5M_STAGE_UI);
  look();
  expect(reached(m)).toEqual([1.5, 2, 2, null]);
  expect(attached).toEqual([f.machine]);
  expect(m.shown).toBe(true);
  expect(m.progress()!.done).toBe(false);
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER);
  look();
  look();
  expect(reached(m)).toEqual([1.5, 2, 2, 2.5]);
  expect(m.progress()!.done).toBe(true);
  expect(attached).toHaveLength(1);
});

test('a visitor can watch the start before there is a picture', async () => {
  const f = fake();
  const { m, attached, look } = page(async () => f.made);
  void m.start(DISK);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_KERNEL);
  m.show();
  m.show();
  expect(attached).toHaveLength(1);
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER);
  look();
  expect(m.progress()!.done).toBe(true);
  expect(attached).toHaveLength(1);
});

test('the first listener of the console gets what was printed before, up to 1 MiB', () => {
  const f = fake();
  fromPowerOn(f.machine);
  for (let i = 0; i < 5; i++) f.print(256 << 10, i);
  const heard: number[] = [];
  f.machine.onConsole((b) => void heard.push(b[0]!));
  expect(heard).toEqual([1, 2, 3, 4]);
  f.print(1, 5);
  expect(heard).toEqual([1, 2, 3, 4, 5]);
});

test('a machine that fails is given up with its reason', async () => {
  const f = fake();
  const { m, attached, reports, look } = page(async () => f.made);
  void m.start(DISK);
  await settle();
  f.fail('QEMU ended: exit code 1');
  look();
  expect(reports).toEqual(['QEMU ended: exit code 1']);
  expect(f.calls).toEqual(['dispose']);
  expect(m.progress()).toBeNull();
  expect(m.failure).toBe('QEMU ended: exit code 1');
  expect(attached).toHaveLength(0);
});

test('an unreadable disk is reported', async () => {
  const { m, reports } = page(() => Promise.reject(new Error('no kernel')));
  await m.start(DISK);
  expect(reports).toEqual(['no kernel']);
  expect(m.failure).toBe('no kernel');
});

test('a machine that arrives after the visitor stopped it is disposed of and not shown', async () => {
  const f = fake();
  let arrive = (_: Made) => {};
  const { m, attached } = page(() => new Promise((done) => (arrive = done)));
  const start = m.start(DISK);
  await settle();
  await m.stop();
  arrive(f.made);
  await start;
  jest.advanceTimersByTime(1000);
  expect(f.calls).toEqual(['dispose']);
  expect(attached).toHaveLength(0);
});

test('a saved machine goes on at once; the machine runs again after it was saved', async () => {
  const f = fake();
  const asked: boolean[] = [];
  const plastic = { count: 0, f32: new Float32Array(), meta: new Uint32Array(), tEnd: new Float64Array() };
  const { m, attached, look } = page(async (_, restore) => {
    asked.push(restore);
    return { ...f.made, restored: true, plastic };
  });
  void m.start(DISK, true);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER);
  look();
  expect(asked).toEqual([true]);
  expect(attached).toHaveLength(1);
  expect(m.progress()).toMatchObject({ done: true, restored: true });
  expect(m.takePlastic()).toBe(plastic);
  expect(m.takePlastic()).toBeNull();
  expect(await m.save(() => f.calls.push('replace'))).toEqual({ bytes: 61, own: 1.5 });
  expect(f.calls).toEqual(['read', 'replace', 'keep', 'resume']);
});

test('a page that has started a machine needs to be replaced after it', async () => {
  const f = fake();
  let give = (_: Made) => {};
  const { m } = page(() => new Promise<Made>((done) => (give = done)));
  void m.start(DISK);
  await settle();
  await m.stop();
  give(f.made);
  await settle();
  expect(f.calls).toEqual(['dispose']);
  expect(m.spent).toBe(false);
  void m.start(DISK);
  await settle();
  give(f.made);
  await settle();
  expect(m.spent).toBe(true);
  await m.stop();
  expect(m.spent).toBe(true);
});

test('a machine that cannot be saved runs on', async () => {
  const f = fake();
  const { m } = page(async () => ({ ...f.made, keep: () => Promise.reject(new Error('no room')) }));
  let replaced = 0;
  const save = () => m.save(() => replaced++);
  await expect(save()).rejects.toThrow('No machine');
  void m.start(DISK);
  await settle();
  await expect(save()).rejects.toThrow('no room');
  expect(replaced).toBe(1);
  expect(f.calls).toEqual(['read', 'resume']);
  expect(m.progress()!.restored).toBeNull();
});

test('an earlier saved machine stays when the new state cannot be read', async () => {
  const f = fake();
  const { m } = page(async () => ({ ...f.made, read: () => Promise.reject(new Error('Unplug the USB stick')) }));
  void m.start(DISK);
  await settle();
  let replaced = 0;
  await expect(m.save(() => replaced++)).rejects.toThrow('Unplug the USB stick');
  expect(replaced).toBe(0);
  expect(f.calls).toEqual(['resume']);
});

test('a browser without the features gets a reason and a way out', () => {
  expect(unfit('WebAssembly tail calls')).toContain('Chrome');
  expect(unfit('cross-origin isolation (SharedArrayBuffer)')).toContain('Reload the page');
});
