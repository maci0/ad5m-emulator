// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import type { PickedDisk } from '../disk/recipe-disk';
import type { BackendStatus, TwinBackend, TwinSnapshot } from '../twin/backend';
import { Ad5mBootStage } from '../twin/layout.gen';
import { BrowserMachine, type Loading, type Maker, fromPowerOn, type Machine, type Made, obstacle, unfit } from './machine';

const DISK: PickedDisk = { kind: 'blob', blob: new Blob() };

/** A machine whose state the test sets. */
function fake() {
  const calls: string[] = [];
  let status: BackendStatus = { phase: 'idle' };
  let snapshot: TwinSnapshot | null = null;
  let started = () => {};
  let print = (_: Uint8Array) => {};
  const heard = new Set<(s: BackendStatus) => void>();
  const machine = {
    status: () => status,
    onStatus: (fn: (s: BackendStatus) => void) => {
      heard.add(fn);
      return () => heard.delete(fn);
    },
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
      return { data: new Uint8Array(1), moment: null };
    },
    keep: async () => {
      calls.push('keep');
      return 61;
    },
    disk: { id: 'd', recipe: null, stores: true, shared: false, startedOnce: null, forgeX: undefined, bytes: 0, full: false, onChange: null },
    run: { startTime: 0, history: () => [], digest: () => Promise.reject(new Error('unused')), repeated: null },
  };
  return {
    machine, made, calls,
    load: (done: number, total: number) => {
      status = { phase: 'loading', label: 'Loading QEMU', done, total };
    },
    print: (n: number, value: number) => print(new Uint8Array(n).fill(value)),
    run: (bootStage: number) => {
      status = { phase: 'running' };
      for (const fn of heard) fn(status);
      snapshot = { bootStage, vtimeNs: 1_500_000_000n, timeRatio: 0.25 } as TwinSnapshot;
      started();
    },
    fail: (message: string) => {
      status = { phase: 'error', message };
      for (const fn of heard) fn(status);
    },
  };
}

function page(make: Maker['make']) {
  const attached: TwinBackend[] = [];
  const reports: string[] = [];
  const time = { ms: 0 };
  /** What the header tells about the shown machine. */
  const told: { rate: { x: number; atNs: bigint } | null } = { rate: null };
  const m = new BrowserMachine({ attachLive: (b) => void attached.push(b), report: (w) => void reports.push(w), liveRate: () => told.rate }, { make, build: async () => 'b1' }, () => time.ms);
  /** Half a second later the machine is looked at once. */
  const look = () => {
    time.ms += 500;
    jest.advanceTimersByTime(500);
  };
  return { m, attached, reports, told, look };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const reached = (m: BrowserMachine) => m.progress()!.steps.map((s) => s.at);

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

test('the page shows the machine at its first picture and follows it until Klipper has the boards', async () => {
  const f = fake();
  const { m, attached, told, look } = page(async () => f.made);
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
  expect(m.progress()).toMatchObject({ own: { time: 1.5, speed: 0.25 }, done: false });
  // The numbers of the header, not newer ones beside them.
  told.rate = { x: 0.5, atNs: 1_200_000_000n };
  expect(m.progress()!.own).toEqual({ time: 1.2, speed: 0.5 });
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER);
  look();
  look();
  expect(reached(m)).toEqual([1.5, 2, 2, 2.5]);
  expect(m.progress()!.done).toBe(true);
  expect(attached).toHaveLength(1);
});

test('a stick can go in as soon as the machine runs, once', async () => {
  const f = fake();
  const { m, attached } = page(async () => f.made);
  const ran: unknown[] = [];
  m.onRun = (port) => ran.push(port);
  void m.start(DISK);
  await settle();
  expect(ran).toEqual([]);
  f.run(Ad5mBootStage.AD5M_STAGE_BROM);
  f.run(Ad5mBootStage.AD5M_STAGE_BOOT0);
  expect(ran).toEqual([f.machine]);
  expect(attached).toEqual([]);
});

test('Forge-X is for an own image, and for a recipe that says so', async () => {
  const recipe = (more: object) => ({ kind: 'recipe', recipe: { version: 2, ...more } }) as unknown as PickedDisk;
  for (const [disk, want] of [[DISK, true], [recipe({}), false], [recipe({ add_ons: false }), false], [recipe({ add_ons: true }), true]] as const) {
    const { m } = page(async () => fake().made);
    void m.start(disk);
    await settle();
    expect(m.addOns).toBe(want);
  }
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

test('a shown machine that stops stays, and nothing of it goes on counting', async () => {
  const f = fake();
  const { m, reports, look } = page(async () => f.made);
  void m.start(DISK);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_KERNEL);
  look();
  m.show();
  expect(m.progress()).toMatchObject({ waited: 0.5, ended: null });
  let told = 0;
  m.onChange = () => void told++;
  f.fail('exit code 1');
  // Together with the page, not half a second later.
  expect(told).toBe(1);
  look();
  look();
  expect(told).toBe(1);
  expect(m.progress()).toMatchObject({ waited: 0.5, ended: 'exit code 1', shown: true, done: false });
  // The page tells the end itself, over the last picture.
  expect(reports).toEqual([]);
  expect(f.calls).toEqual([]);
});

test('it is told once when the run of a machine that is up can no longer be repeated', async () => {
  const f = fake();
  let history: ReturnType<Made['run']['history']> = [];
  f.made.run.history = () => history;
  const { m, look } = page(async () => f.made);
  void m.start(DISK);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER);
  look();
  expect(m.progress()?.done).toBe(true);
  let told = 0;
  m.onChange = () => void told++;
  look();
  expect(told).toBe(0);
  history = 'camera';
  look();
  look();
  expect(told).toBe(1);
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

test('a start tells what it loads, and a file that does not come waits for the visitor', async () => {
  const f = fake();
  let on: Loading | null = null;
  let arrive = (_: Made) => {};
  const { m, reports } = page((_disk, _restore, _version, _shared, loading) => {
    on = loading;
    return new Promise((done, stopped) => {
      arrive = done;
      loading.signal.addEventListener('abort', () => stopped(loading.signal.reason));
    });
  });
  const start = m.start(DISK);
  await settle();
  const loading = on! as Loading;
  loading.onBytes('emulator', 1_500_000, 5_800_000);
  expect(m.progress()).toMatchObject({ doing: 'Loading the emulator, 1.5 of 5.8 MB', trouble: null });
  let again = 0;
  loading.onTrouble({ text: 'It does not come.', state: 'stopped' }, () => again++);
  expect(m.progress()).toMatchObject({ trouble: { text: 'It does not come.' } });
  expect(m.failure).toBeNull();
  m.retryDownload();
  expect(again).toBe(1);
  loading.onTrouble(null, () => {});
  loading.onBytes('disk', 3_000_000, 0);
  expect(m.progress()).toMatchObject({ doing: 'Reading the disk, 3.0 MB loaded for it', trouble: null });
  // The machine runs now and needs more of its disk: its own steps stay in view.
  arrive(f.made);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_KERNEL);
  jest.advanceTimersByTime(500);
  loading.onBytes('disk', 4_000_000, 0);
  expect(m.progress()).toMatchObject({ doing: 'Kernel' });
  await start;
  await m.stop();
  expect(loading.signal.aborted).toBe(true);

  // A start that is cancelled while it waits is no failure.
  void m.start(DISK);
  await settle();
  await m.stop();
  await settle();
  expect([m.failure, reports]).toEqual([null, []]);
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

test('only a machine that was shown uses the page up', async () => {
  const f = fake();
  const { m, attached, look } = page(async () => f.made);
  void m.start(DISK);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_KERNEL);
  look();
  await m.stop();
  expect(f.calls).toEqual(['dispose']);
  expect(m.spent).toBe(false);
  void m.start(DISK);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_UI);
  look();
  expect(attached).toEqual([f.machine]);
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
  expect(unfit('WebAssembly tail calls')).toContain('Chrome, Edge or Firefox');
  expect(unfit('cross-origin isolation (SharedArrayBuffer)')).toContain('Reload the page');
});

test('a browser that gives too little memory is named before anything is downloaded', () => {
  expect(obstacle(() => null, () => true)).toBeNull();
  expect(obstacle(() => null, () => false)).toContain('2 GB of memory in one piece');
  // The feature first: without isolation there is no shared memory either.
  expect(obstacle(() => 'WebAssembly tail calls', () => false)).toBe(unfit('WebAssembly tail calls'));
});
