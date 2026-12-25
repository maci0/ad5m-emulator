// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import type { PickedDisk } from '../disk/recipe-disk';
import type { BackendStatus, TwinBackend, TwinSnapshot } from '../twin/backend';
import { Ad5mBootStage, Ad5mInput } from '../twin/layout.gen';
import type { StateDigest } from '../twin/wasm-backend';
import { imageText, longText, standsText, startingText } from './boot';
import { BrowserMachine, type Loading, type Maker, fromPowerOn, type Machine, type Made, obstacle, type SharedRun, unfit } from './machine';

const DISK: PickedDisk = { kind: 'blob', blob: new Blob() };

/** What isHome() looks for: a blue house and a grey gear. */
function home(): Uint8ClampedArray {
  const px = new Uint8ClampedArray(800 * 480 * 4);
  for (const [y0, rgb] of [[72, [50, 141, 251]], [324, [200, 200, 200]]] as const) {
    for (let y = y0; y < y0 + 40; y++) for (let x = 20; x < 60; x++) px.set(rgb, (y * 800 + x) * 4);
  }
  return px;
}

/** A machine whose state the test sets. */
/** For a save. */
const WHAT = { version: '5.2.0', build: 'b', recipe: null };

function fake(direct = true) {
  const calls: string[] = [];
  let status: BackendStatus = { phase: 'idle' };
  let snapshot: TwinSnapshot | null = null;
  let picture: Uint8ClampedArray | null = null;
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
    framebuffer: () => picture,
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
    disk: { id: 'd', recipe: null, stores: true, shared: false, startedOnce: null, forgeX: undefined, software: undefined, bytes: 0, full: false, onChange: null },
    run: { startTime: 0, direct, history: () => [], digest: () => Promise.reject(new Error('unused')), repeated: null },
  };
  return {
    machine, made, calls,
    load: (done: number, total: number) => {
      status = { phase: 'loading', label: 'Loading QEMU', done, total };
    },
    pause: () => {
      status = { phase: 'paused' };
      for (const fn of heard) fn(status);
    },
    print: (n: number, value: number) => print(new Uint8Array(n).fill(value)),
    show: (px: Uint8ClampedArray | null) => void (picture = px),
    run: (bootStage: number, seconds = 1.5, inputs = 0) => {
      status = { phase: 'running' };
      for (const fn of heard) fn(status);
      snapshot = { bootStage, inputs, vtimeNs: BigInt(seconds * 1e9), timeRatio: 0.25 } as TwinSnapshot;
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

test('the page shows the machine at its first picture and follows it until the printer is ready', async () => {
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
  expect(reached(m)).toEqual([1.5, null, null, null, null]);
  expect(attached).toHaveLength(0);
  // The stage between them passed unseen.
  f.run(Ad5mBootStage.AD5M_STAGE_UI);
  look();
  expect(reached(m)).toEqual([1.5, 2, 2, null, null]);
  expect(attached).toEqual([f.machine]);
  expect(m.shown).toBe(true);
  expect(m.progress()).toMatchObject({ own: { time: 1.5, speed: 0.25 }, done: false });
  // The numbers of the header, not newer ones beside them.
  told.rate = { x: 0.5, atNs: 1_200_000_000n };
  expect(m.progress()!.own).toEqual({ time: 1.2, speed: 0.5 });
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER);
  look();
  look();
  // The display still says "Initialization...".
  expect(reached(m)).toEqual([1.5, 2, 2, 2.5, null]);
  expect(m.progress()!.done).toBe(false);
  f.show(home());
  look();
  expect(reached(m)).toEqual([1.5, 2, 2, 2.5, 3.5]);
  expect(m.progress()!.done).toBe(true);
  expect(attached).toHaveLength(1);
  // It restarts: the same once more.
  f.show(null);
  f.run(Ad5mBootStage.AD5M_STAGE_KERNEL);
  look();
  expect(reached(m)).toEqual([0, null, null, null, null]);
  expect(m.progress()!.done).toBe(false);
});

test('U-Boot is a step of a printer that starts from its boot loader', async () => {
  const f = fake(false);
  const { m, look } = page(async () => f.made);
  // A package that is taken out before the kernel runs is not found by it.
  let packaged = true;
  m.packaged = () => packaged;
  void m.start(DISK);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_BROM, 0.001);
  look();
  expect(m.progress()).toMatchObject({ doing: 'Boot ROM', direct: false });
  expect(m.progress()!.steps.map((s) => s.name)[0]).toBe('U-Boot loads the kernel');
  f.run(Ad5mBootStage.AD5M_STAGE_UBOOT, 0.1);
  look();
  expect(m.progress()).toMatchObject({ doing: 'U-Boot', installs: false });
  expect(reached(m)).toEqual([1, null, null, null, null, null]);
  packaged = false;
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER, 30);
  f.show(home());
  look();
  expect(reached(m)).toEqual([1, 1.5, 1.5, 1.5, 1.5, 1.5]);
  expect(m.progress()).toMatchObject({ done: true, installs: false });
  // Its restart passes through all of them again.
  f.show(null);
  f.run(Ad5mBootStage.AD5M_STAGE_UBOOT, 31);
  look();
  expect(reached(m)).toEqual([0, null, null, null, null, null]);
});

test('of an own image the page says from where it starts', () => {
  expect(imageText(false)).toContain('from its own boot loader');
  expect(imageText(true)).toContain('without U-Boot');
});

test('a printer that was saved switched off is shown, so that its power button can be pressed', async () => {
  const f = fake();
  f.made.restored = true;
  const { m, attached, look } = page(async () => f.made);
  void m.start(DISK, true);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_OFF, 90, Ad5mInput.AD5M_IN_SWITCHED_OFF);
  look();
  expect(m.progress()).toMatchObject({ off: true, shown: true });
  expect(attached).toEqual([f.machine]);
});

test('a printer that has switched itself off is not one that starts', async () => {
  const f = fake();
  const { m, look } = page(async () => f.made);
  void m.start(DISK);
  await settle();
  f.show(home());
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER);
  look();
  look();
  expect(m.progress()).toMatchObject({ done: true, off: false });
  f.run(Ad5mBootStage.AD5M_STAGE_OFF, 60, Ad5mInput.AD5M_IN_SWITCHED_OFF);
  look();
  look();
  expect(m.progress()).toMatchObject({ done: true, off: true, ended: null });
  // Its power button.
  f.run(Ad5mBootStage.AD5M_STAGE_BOOT0, 90);
  look();
  expect(m.progress()).toMatchObject({ done: false, off: false, restored: null });
  expect(reached(m)).toEqual([null, null, null, null, null]);
});

test('a printer whose display is not known is ready after 15 s of its own clock', async () => {
  const f = fake();
  const { m, look } = page(async () => f.made);
  void m.start(DISK);
  await settle();
  f.show(new Uint8ClampedArray(800 * 480 * 4));
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER, 30);
  look();
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER, 44.9);
  look();
  expect(m.progress()!.done).toBe(false);
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER, 45);
  look();
  expect(m.progress()!.done).toBe(true);
});

test('tells how long no step has come, by the clock of the printer, until it is ready', async () => {
  const f = fake();
  const { m, look } = page(async () => f.made);
  void m.start(DISK);
  await settle();
  expect(m.progress()!.still).toBeNull();
  f.run(Ad5mBootStage.AD5M_STAGE_KERNEL, 2);
  look();
  f.run(Ad5mBootStage.AD5M_STAGE_KERNEL, 65);
  look();
  expect(m.progress()!.still).toBe(63);
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER, 66);
  look();
  expect(m.progress()!.still).toBe(0);
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER, 90);
  look();
  expect(m.progress()).toMatchObject({ done: true, still: null });
});

test('tells an install from a start that is stuck, until the printer starts again', async () => {
  const f = fake();
  const { m, look } = page(async () => f.made);
  let packaged = true;
  m.packaged = () => packaged;
  void m.start(DISK);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_USERSPACE, 47);
  look();
  f.run(Ad5mBootStage.AD5M_STAGE_UI, 103);
  look();
  f.run(Ad5mBootStage.AD5M_STAGE_UI, 192);
  look();
  expect(m.progress()).toMatchObject({ still: 89, installs: true });
  expect(longText({ still: 1, installs: true, shown: true })).toBe('The printer found a package on the stick. An install takes some minutes. How far it is, when it is done and what to do then stands on its display.');
  // "About two minutes" would stand right below it.
  expect([startingText({ installs: true, forgeX: false }), startingText({ installs: false, forgeX: false }), startingText({ installs: false, forgeX: true })])
    .toEqual(['', expect.stringMatching(/^This takes about two minutes/), expect.stringMatching(/^With Forge-X a start takes about three minutes/)]);
  // At its end the stick is taken out, and the display waits for a press.
  packaged = false;
  f.run(Ad5mBootStage.AD5M_STAGE_UI, 400);
  look();
  expect(m.progress()!.installs).toBe(true);
  f.run(Ad5mBootStage.AD5M_STAGE_USERSPACE, 410);
  look();
  f.run(Ad5mBootStage.AD5M_STAGE_USERSPACE, 480);
  look();
  expect(m.progress()).toMatchObject({ still: 70, installs: false });
  // The start after an update of the official firmware writes both boards in a step of this length.
  expect(longText({ still: 70, installs: false, shown: false })).toBe('');
  expect(longText({ still: 130, installs: false, shown: false })).toBe('The last step came 2:10 of its own clock ago, longer than usual. What the printer reports is in its console, after "Watch it start".');
});

test('a package that comes after the printer has looked is not installed', async () => {
  const f = fake();
  const { m, look } = page(async () => f.made);
  let packaged = false;
  m.packaged = () => packaged;
  void m.start(DISK);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_USERSPACE, 5);
  look();
  packaged = true;
  f.run(Ad5mBootStage.AD5M_STAGE_UI, 17);
  look();
  expect(m.progress()!.installs).toBe(false);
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

test('and again once the run of a link is repeated', async () => {
  const f = fake();
  const done = Promise.withResolvers<StateDigest>();
  f.made.run.repeated = done.promise;
  const { m } = page(async () => f.made);
  const ran: unknown[] = [];
  m.onRun = (port) => ran.push(port);
  const shared: SharedRun = { machine: '0123456789ab', recipe: '0123456789ab', version: '5.2.0', startTime: 0, inputs: [], until: 5n, digest: 'd', filament: '#ffffff', direct: true, dir: '', current: true };
  void m.start(DISK, false, '5.2.0', shared);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_KERNEL);
  expect(ran).toEqual([f.machine]);
  // Its port takes a stick only once it goes on.
  f.pause();
  done.resolve({ at: 5n, digest: 'd' });
  await settle();
  expect(f.calls).toEqual(['resume']);
  expect(ran).toEqual([f.machine]);
  f.run(Ad5mBootStage.AD5M_STAGE_KERNEL);
  expect(ran).toEqual([f.machine, f.machine]);
});

test('an emulator that ends while it repeats the run of a link has not reached its state', async () => {
  const shared: SharedRun = { machine: '0123456789ab', recipe: '0123456789ab', version: '5.2.0', startTime: 0, inputs: [], until: 5n, digest: 'd', filament: '#ffffff', direct: true, dir: '', current: true };
  const cut = 'The run of the link did not reach its end';
  for (const link of [shared, null]) for (const shown of [false, true]) {
    const f = fake();
    f.made.run.repeated = link && new Promise(() => {});
    const { m, look } = page(async () => f.made);
    void m.start(DISK, false, '5.2.0', link);
    await settle();
    f.run(shown ? Ad5mBootStage.AD5M_STAGE_UI : Ad5mBootStage.AD5M_STAGE_KERNEL);
    look();
    expect([m.shown, m.cut]).toEqual([shown, null]);
    f.fail('It stopped');
    look();
    expect(m.cut).toBe(!link ? null : shown ? `${cut}, so this is not the state that was shared.` : `${cut}, so the state that was shared cannot be shown.`);
    expect(m.failure).toBe(shown ? null : link ? `It stopped. ${m.cut}` : 'It stopped');
    if (shown) expect(m.progress()!.ended).toBe('It stopped');
    // The next start has nothing to do with it.
    void m.start(DISK);
    await settle();
    expect(m.cut).toBeNull();
    await m.stop();
  }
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
  f.show(home());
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
  f.show(home());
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
  expect((await m.save(WHAT)).about).not.toHaveProperty('software');
  f.calls.length = 0;
  // An update from a stick.
  Object.assign(f.made.disk, { software: '5.3.0' });
  expect(await m.save(WHAT)).toMatchObject({ bytes: 61, about: { ...WHAT, software: '5.3.0', own: 1.5 } });
  expect(f.calls).toEqual(['read', 'keep', 'resume']);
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
  await expect(m.save(WHAT)).rejects.toThrow('No printer');
  void m.start(DISK);
  await settle();
  await expect(m.save(WHAT)).rejects.toThrow('no room');
  expect(f.calls).toEqual(['read', 'resume']);
  expect(m.progress()!.restored).toBeNull();
});

test('a state is stored together with what the page tells of it', async () => {
  const f = fake();
  const kept: unknown[] = [];
  const { m } = page(async () => ({ ...f.made, keep: async (_, about) => { kept.push(about); return 61; } }));
  void m.start(DISK);
  await settle();
  const from = Date.now();
  const { about } = await m.save(WHAT);
  expect(kept).toEqual([about]);
  expect(about.at).toBeGreaterThanOrEqual(from);
});

test('nothing is stored when the state cannot be read', async () => {
  const f = fake();
  const { m } = page(async () => ({ ...f.made, read: () => Promise.reject(new Error('Take the USB stick out')) }));
  void m.start(DISK);
  await settle();
  await expect(m.save(WHAT)).rejects.toThrow('Take the USB stick out');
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

test('a printer that waits for its disk is not saved, and says why', async () => {
  const f = fake();
  let trouble: Loading['onTrouble'] = () => {};
  const { m, look } = page(async (_disk, _restore, _version, _shared, on) => {
    trouble = on.onTrouble;
    return f.made;
  });
  void m.start(DISK);
  await settle();
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER);
  look();
  f.made.disk.full = true;
  await expect(m.save(WHAT)).rejects.toThrow('no room for its disk. Make room first');
  f.made.disk.full = false;
  trouble({ text: 'no data came', state: 'stopped' }, () => {});
  await expect(m.save(WHAT)).rejects.toThrow('until a part of its disk has come');
  trouble(null, () => {});
  expect(f.calls).toEqual([]);
  expect((await m.save(WHAT)).bytes).toBe(61);
});

test('a saved machine that the successor of its emulator cannot open is told apart from other failures', async () => {
  const from = 'machine-000000000001/';
  const run = async (savedBy: string | null, restored: boolean, ran: boolean) => {
    const f = fake();
    f.made.restored = restored;
    const asked: (string | null)[] = [];
    const { m, look } = page(async (...a) => { asked.push(a[5], a[6]); return f.made; });
    void m.start(DISK, true, '5.2.0', null, null, savedBy);
    await settle();
    if (ran) f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER);
    look();
    f.fail('The saved state does not fit this version of the emulator.');
    look();
    expect(asked).toEqual([null, savedBy]);
    return m.unopened;
  };
  expect(await run(from, true, false)).toBe(from);
  expect(await run(null, true, false)).toBeNull();
  // It was gone, so the printer started from power on.
  expect(await run(from, false, false)).toBeNull();
  expect(await run(from, true, true)).toBeNull();
});

test('that the successor could not open a saved machine is known until another one starts', async () => {
  const { m } = page(async () => fake().made);
  m.unopened = 'machine-a063fe61d2bc/';
  // In its own emulator, which a new start has to find again if that stands.
  void m.start(DISK, true, '5.2.0', null, 'machine-a063fe61d2bc/', null);
  await settle();
  expect(m.unopened).toBe('machine-a063fe61d2bc/');
  void m.start(DISK, false, '5.2.0');
  await settle();
  expect(m.unopened).toBeNull();
});

test('an emulator that stands is told in each phase, goes away by itself, and cannot be saved', async () => {
  const f = fake();
  const { m, look } = page(async () => f.made);
  const stands = (on: boolean) => Object.assign(f.machine, { stands: on });
  let changes = 0;
  void m.start(DISK);
  await settle();
  look();
  expect(m.progress()!.stands).toBe(null);
  stands(true);
  look();
  expect(m.progress()!.stands).toBe('start');
  stands(false);
  look();
  expect(m.progress()!.stands).toBe(null);
  f.run(Ad5mBootStage.AD5M_STAGE_KLIPPER);
  f.show(home());
  look();
  look();
  expect(m.progress()!.done).toBe(true);
  // Also when nothing else is looked at any more.
  m.onChange = () => { changes++; };
  stands(true);
  look();
  expect([m.progress()!.stands, changes]).toEqual(['run', 1]);
  await expect(m.save(WHAT)).rejects.toThrow('its emulator stands still');
  // The printer restarts with other boot files, as another machine.
  f.load(0, 1);
  look();
  expect(m.progress()!.stands).toBe('restart');
});

test('the message about a standing emulator says what is kept and what is lost', () => {
  const kept = { stores: true, shared: false, recipe: 'a' };
  const say = (stands: 'start' | 'restart' | 'run', restored: boolean | null, disk: Parameters<typeof standsText>[1]) => standsText({ stands, restored }, disk);
  expect(say('start', null, kept)).toContain('its disk stays in this browser as it is.');
  expect(say('start', true, kept)).toContain('The saved state stays as it is, and the printer goes on from it.');
  expect(say('start', null, { ...kept, stores: false })).toContain('so nothing is lost.');
  expect(say('start', null, null)).toContain('so nothing is lost.');
  expect(say('start', null, { stores: false, shared: true, recipe: 'a' })).toMatch(/repeated from its beginning\.$/);
  expect(say('run', null, { stores: false, shared: true, recipe: 'a' })).toMatch(/What was done after it is lost\.$/);
  for (const phase of ['run', 'restart'] as const) {
    expect(say(phase, null, kept)).toContain('only what it was writing at that moment can be missing.');
    expect(say(phase, true, kept)).toContain('The saved state stays too.');
    expect(say(phase, null, { ...kept, stores: false })).toContain('Nothing of it is kept.');
    expect(say(phase, null, kept).includes('is lost')).toBe(phase === 'run');
  }
  expect(say('start', null, { ...kept, recipe: null })).toContain('Your image then has to be chosen again.');
});
