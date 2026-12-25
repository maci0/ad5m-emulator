// The live pictures of the chamber camera and what they mean for a link. QEMU
// is a stand-in: a bridge and a twin region without a machine behind them.
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, expect, jest, type Mock, spyOn, test } from 'bun:test';
import { BridgeWord as W, VmBridge } from '../vm/bridge';
import { BrowserMachine } from '../ui/machine';
import { Vm, type VmOptions } from '../vm/machine';
import {
  AD5M_CMD_RECORD_SIZE, AD5M_TWIN_ABI, AD5M_TWIN_MAGIC, Ad5mCmdOp as Op, Ad5mCmdRecordLayout as Cmd, Ad5mInput, Ad5mTwinHeaderLayout as Header, Ad5mTwinStateLayout as State,
} from './layout.gen';
import { STANDS_MS } from './standstill';
import { WasmBackend, type WasmBackendOptions } from './wasm-backend';

const BRIDGE = 1024;
const POLL = 2048;
const RINGS = 4096;
const PICTURE = 8192;
const REGION = 16384;
const STATE = 48;
const COMMANDS = 4096;
/** Of struct WasmBridge, in 64-bit units: vtime_ns, stop_at_ns, stopped_ns. */
const Clock = { vtime: 7, stopAt: 14, stopped: 15 } as const;
const WANTED = 1;
const READY = 2;
const JPEG = new Uint8Array([255, 216, 7]);

class Machine {
  readonly memory = new SharedArrayBuffer(65536);
  readonly words = new Uint32Array(this.memory, BRIDGE, 54);
  readonly clocks = new BigUint64Array(this.memory, BRIDGE, 27);
  readonly bridge: VmBridge;
  /** What was begun, in order. */
  readonly steps: string[] = [];
  ended = false;
  /** It takes this long to end. */
  leaving = Promise.resolve();
  /** Ends the save that runs. */
  saved = () => {};
  constructor() {
    const { words } = this;
    words[W.magic] = 0x31524257;
    words[W.pollSeq] = POLL;
    words[W.inAddr] = words[W.outAddr] = RINGS;
    words[W.inSize] = words[W.outSize] = 16;
    words[W.cameraAddr] = PICTURE;
    this.bridge = new VmBridge(this.memory, BRIDGE);
    const region = new DataView(this.memory, REGION);
    region.setUint32(Header.abi, AD5M_TWIN_ABI, true);
    region.setUint32(Header.off_state, STATE, true);
    for (const at of [Header.off_dep_ring, Header.off_uart_ring, Header.off_mmio_ring]) region.setUint32(at, 1024, true);
    region.setUint32(Header.off_cmd_ring, COMMANDS, true);
    region.setUint32(Header.magic, AD5M_TWIN_MAGIC, true);
  }
  set running(on: boolean) { this.words[W.running] = on ? 1 : 0; }
  save(): Promise<{ data: Uint8Array; moment: null }> {
    this.steps.push('save');
    this.running = false;
    return new Promise((r) => { this.saved = () => r({ data: JPEG, moment: null }); });
  }
  /** The guest reads the camera. */
  ask(): void { this.words[W.camera] = WANTED; }
  get answered(): boolean { return this.words[W.camera] === READY; }
  /** What QEMU does at the time of stopAt(). */
  reach(ns: bigint): void {
    this.running = false;
    this.clocks[Clock.stopped] = ns;
    this.clocks[Clock.stopAt] = 0n;
    this.words[W.digest] = 2;
  }
}

const backends: WasmBackend[] = [];
const spies: { mockRestore(): void }[] = [];
afterEach(async () => {
  for (const b of backends.splice(0)) await b.dispose();
  for (const s of spies.splice(0)) s.mockRestore();
});

const camera = { chamberPicture: async () => JPEG };

/** `started`: a machine for each start. */
async function start(options: Partial<WasmBackendOptions>) {
  const started: Machine[] = [];
  spies.push(spyOn(Vm, 'start').mockImplementation(async (o: VmOptions) => {
    const m = new Machine();
    o.prepare?.(m.bridge);
    m.running = true;
    started.push(m);
    return {
      bridge: m.bridge, twinAddress: () => REGION, dispose: async () => { await m.leaving; m.ended = true; }, saveState: () => m.save(), setUsbImage: () => m.steps.push('stick'),
      clearUsbImage: async () => { m.steps.push('clear'); }, readUsb: async () => {
        if (m.steps.findLast((step) => step !== 'save') !== 'stick') throw new Error('The USB stick cannot be read now');
        return JPEG;
      },
    } as unknown as Vm;
  }));
  const backend = new WasmBackend({ moduleUrl: 'none', args: [], ...options });
  backends.push(backend);
  await backend.start();
  return { backend, started, machine: started[0]! };
}

async function until(what: () => boolean): Promise<void> {
  for (const end = performance.now() + 5000; !what();) {
    if (performance.now() > end) throw new Error('It did not happen');
    await Bun.sleep(5);
  }
}
/** Several rounds of the backend. */
const rounds = () => Bun.sleep(80);

test('the camera can ask for pictures from every start on', async () => {
  for (const options of [{}, { resumeFrom: new Uint8Array(1) }, { replay: { inputs: [], until: 10n } }]) {
    expect((await start({ ...camera, ...options })).machine.words[W.cameraLive]).toBe(1);
    spies.pop()!.mockRestore();
  }
  // Nothing on the page makes one.
  expect((await start({})).machine.words[W.cameraLive]).toBe(0);
});

test('an emulator that ends because the printer was switched off says so, another end keeps its reason', async () => {
  for (const [reason, text] of [['exit code 0', 'The printer has switched itself off. It was saved in the emulator of an earlier release, which ends with that.'], ['exit code 1', 'The emulator stopped by itself: exit code 1']] as const) {
    const spy = spyOn(Vm, 'start').mockImplementation(async (o: VmOptions) => {
      o.onExit!(reason);
      throw new Error('It is gone');
    });
    spies.push(spy);
    const backend = new WasmBackend({ moduleUrl: 'none', args: [] });
    backends.push(backend);
    await backend.start();
    expect(backend.status()).toEqual({ phase: 'error', message: text });
    spy.mockRestore();
  }
});

test('an end that comes while the emulator is still being started is the last word', async () => {
  const reason = 'the disk cannot be opened: no room';
  const text = `The emulator stopped by itself: ${reason}`;
  const page = (backend: WasmBackend) => new BrowserMachine({ attachLive() {}, report() {}, liveRate: () => null }, {
    build: async () => 'b',
    make: async () => ({
      machine: Object.assign(backend, { retryDisk() {}, releaseDisk() {} }), restored: false, plastic: null, read: () => Promise.reject(new Error('unused')), keep: () => Promise.reject(new Error('unused')),
      disk: { id: 'd', recipe: null, stores: false, shared: false, startedOnce: null, forgeX: undefined, software: undefined, bytes: 0, full: false, onChange: null },
      run: { startTime: 0, direct: false, history: () => [], digest: () => Promise.reject(new Error('unused')), repeated: null },
    }),
  });
  for (const options of [{}, { resumeFrom: new Uint8Array(1) }, { replay: { inputs: [], until: 10n } }] satisfies Partial<WasmBackendOptions>[]) {
    // The disk opens beside the module, so its worker can fail before Vm.start() returns.
    const held = Promise.withResolvers<void>();
    const { promise: begun, resolve: begins } = Promise.withResolvers<VmOptions>();
    let disposed = 0;
    const spy = spyOn(Vm, 'start').mockImplementation(async (o: VmOptions) => {
      const m = new Machine();
      o.prepare?.(m.bridge);
      m.running = true;
      begins(o);
      await held.promise;
      return { bridge: m.bridge, twinAddress: () => REGION, dispose: async () => { disposed++; } } as unknown as Vm;
    });
    spies.push(spy);
    const backend = new WasmBackend({ moduleUrl: 'none', args: [], ...options });
    backends.push(backend);
    const phases: string[] = [];
    backend.onStatus((s) => phases.push(s.phase));
    const browser = page(backend);
    const started = browser.start({ kind: 'blob', blob: new Blob() });
    (await begun).onExit!(reason);
    held.resolve();
    await started;
    await rounds();
    expect(phases).toEqual(['loading', 'error']);
    expect(backend.status()).toEqual({ phase: 'error', message: options.resumeFrom ? 'The saved state does not fit this version of the emulator. Start the printer again.' : text });
    // The page looks twice a second.
    await until(() => browser.failure !== null);
    expect(browser.progress()).toBeNull();
    await until(() => disposed === 1);
    spy.mockRestore();
  }
});

test('nor does a restart go on that was under way when the emulator ended', async () => {
  const next = Promise.withResolvers<{ args: string[] }>();
  let asked = false;
  const { backend, started, machine } = await start({ again: () => { asked = true; return next.promise; } });
  await until(() => backend.status().phase === 'running');
  machine.running = false;
  machine.words[W.resets] = 1;
  await until(() => asked);
  (Vm.start as Mock<typeof Vm.start>).mock.calls[0]![0].onExit!('one of its threads failed');
  next.resolve({ args: ['new'] });
  await rounds();
  expect(backend.status()).toEqual({ phase: 'error', message: 'The emulator stopped by itself: one of its threads failed' });
  expect(started).toHaveLength(1);
});

test('a new machine after a reset can ask for pictures too', async () => {
  const { started, machine } = await start({ ...camera, again: async () => ({ args: ['new'] }) });
  machine.running = false;
  machine.words[W.resets] = 1;
  await until(() => started.length === 2);
  expect(started[1]!.words[W.cameraLive]).toBe(1);
});

test('a printer that switches itself off stays the same machine, and looks for new boot files when it starts again', async () => {
  let asked = 0;
  const { started, machine } = await start({ fastBoot: true, again: async () => { asked++; return null; } });
  await rounds();
  const inputs = new Uint32Array(machine.memory, REGION + STATE + State.inputs, 1);
  const reset = async () => {
    machine.running = false;
    machine.words[W.ctl] = 0;
    machine.words[W.resets]!++;
    await until(() => machine.words[W.ctl] !== 0);
    machine.running = true;
    await rounds();
  };
  inputs[0] = Ad5mInput.AD5M_IN_SWITCHED_OFF;
  await reset();
  expect(asked).toBe(0);
  inputs[0] = 0;
  await reset();
  expect(asked).toBe(1);
  expect(started).toHaveLength(1);
});

test('the run can be repeated until the camera gets its first picture', async () => {
  let fails = true;
  const { backend, machine } = await start({ chamberPicture: async () => { if (fails) throw new Error('no picture'); return JPEG; } });
  spies.push(spyOn(console, 'warn').mockImplementation(() => {}));
  await rounds();
  expect(backend.history()).toEqual([]);
  machine.ask();
  await rounds();
  expect(backend.history()).toEqual([]);
  fails = false;
  await until(() => machine.answered);
  expect(backend.history()).toBe('camera');
});

test('an earlier reason stays', async () => {
  const { backend, machine } = await start({ ...camera, before: 'stick' });
  machine.ask();
  await until(() => machine.answered);
  expect(backend.history()).toBe('stick');
});

test('a machine that stands still gets no picture, so its state can still be shared', async () => {
  const { backend, machine } = await start(camera);
  machine.running = false;
  machine.ask();
  await rounds();
  expect(machine.answered).toBe(false);
  expect(backend.history()).toEqual([]);
  machine.running = true;
  await until(() => machine.answered);
});

test('nor does one that is held for a digest', async () => {
  const { backend, machine } = await start(camera);
  await until(() => backend.status().phase === 'running');
  const digest = backend.digest();
  machine.ask();
  await rounds();
  expect(machine.answered).toBe(false);
  machine.reach(5_000_000n);
  expect((await digest).at).toBe(5_000_000n);
  expect(backend.history()).toEqual([]);
});

test('the run of a link is compared before the camera gets a picture', async () => {
  const { backend, machine } = await start({ ...camera, replay: { inputs: [], until: 50_000_000n } });
  // The link was made between the question of the camera and the picture.
  machine.ask();
  await rounds();
  expect(machine.answered).toBe(false);
  machine.reach(5_000_000n);
  await until(() => machine.clocks[Clock.stopAt] === 50_000_000n);
  machine.running = true;
  await rounds();
  expect(machine.answered).toBe(false);
  machine.reach(50_000_000n);
  expect((await backend.replayed()).at).toBe(50_000_000n);
  await rounds();
  expect(machine.answered).toBe(false);
  expect(backend.history()).toEqual([]);
  machine.running = true;
  await until(() => machine.answered);
  expect(backend.history()).toBe('camera');
});

test('a finger that was down at the save is lifted once by inputs that a link carries', async () => {
  const at = { x: 40, y: 176 };
  const { backend, machine } = await start({ resumeFrom: new Uint8Array(1), before: [], finger: at });
  await until(() => backend.status().phase === 'running');
  expect(backend.finger).toEqual(at);
  // Stands in for QEMU, which takes what is in the ring.
  const word = (offset: number) => new Uint32Array(machine.memory, REGION + STATE + offset, 1);
  await until(() => word(State.cmd_head)[0] === 2);
  word(State.cmd_tail)[0] = 2;
  expect(backend.finger).toBeNull();
  expect(backend.history()).toMatchObject([{ op: 1, words: [40, 176, 1, 0, 0] }, { op: 1, words: [40, 176, 0, 0, 0] }]);
});

test('without a finger on the display nothing enters a loaded machine', async () => {
  const { backend } = await start({ resumeFrom: new Uint8Array(1), before: 'disk', finger: null });
  await until(() => backend.status().phase === 'running');
  expect(backend.inputs()).toEqual([]);
});

test('a save, a stick and a digest wait for each other', async () => {
  const { backend, machine } = await start({});
  await until(() => backend.status().phase === 'running');
  const first = backend.digest();
  const save = backend.saveState();
  const stick = backend.plugUsb(new Blob());
  await rounds();
  // Its end lets the machine run, which would spoil the state.
  expect(machine.steps).toEqual([]);
  machine.reach(5_000_000n);
  await first;
  await until(() => machine.steps.length === 1);
  machine.saved();
  expect((await save).data).toBe(JPEG);
  await rounds();
  // The page stores the state, and the machine stands still until resume().
  expect(machine.steps).toEqual(['save']);
  backend.resume();
  machine.running = true;
  await until(() => machine.steps.length === 2);
  expect(machine.steps).toEqual(['save', 'stick']);
  // Stands in for QEMU, which has the stick in the port then.
  new Uint32Array(machine.memory, REGION + STATE + State.inputs, 1)[0] = Ad5mInput.AD5M_IN_USB_STICK;
  machine.words[W.usbAddr] = 1;
  await stick;
});

test('a save that is asked for while the printer restarts by itself comes after that', async () => {
  const boots = Promise.withResolvers<{ args: string[] }>();
  const { backend, started, machine } = await start({ again: () => boots.promise });
  await until(() => backend.status().phase === 'running');
  machine.running = false;
  machine.words[W.resets] = 1;
  // At once: no round of the page has seen the reset.
  const save = backend.saveState();
  await rounds();
  expect(machine.steps).toEqual([]);
  boots.resolve({ args: ['new'] });
  await until(() => started[1]?.steps.length === 1);
  started[1]!.saved();
  expect((await save).data).toBe(JPEG);
  backend.resume();
  expect(machine.steps).toEqual([]);
});

test('a printer that restarts while it is saved is not kept as it was, and goes on after its restart', async () => {
  let asked = 0;
  const { backend, machine } = await start({ again: async () => { asked++; return null; } });
  await until(() => backend.status().phase === 'running');
  const save = backend.saveState();
  await until(() => machine.steps.length === 1);
  machine.words[W.resets] = 1;
  await rounds();
  expect(asked).toBe(0);
  machine.words[W.ctl] = 0;
  machine.saved();
  await expect(save).rejects.toThrow('Save it again');
  backend.resume();
  await until(() => asked === 1 && machine.words[W.ctl] !== 0);
});

/** What QEMU tells of the port. */
function port(m: Machine, plugged: boolean): void {
  new Uint32Array(m.memory, REGION + STATE + State.inputs, 1)[0] = plugged ? Ad5mInput.AD5M_IN_USB_STICK : 0;
  m.words[W.usbAddr] = plugged ? 1 : 0;
}

/** This window can store what the printer writes to a stick. */
function keepSticks(backend: WasmBackend): void {
  spies.push(spyOn(backend, 'keepsUsb', 'get').mockReturnValue(true));
  const locks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_: string, __: unknown, fn: (lock: unknown) => unknown) => await fn({}) } });
  spies.push({ mockRestore: () => { if (locks) Object.defineProperty(navigator, 'locks', locks); else Reflect.deleteProperty(navigator, 'locks'); } });
}

test('a stick that is taken out while the restart makes a new machine is read, and does not go into that one', async () => {
  const { backend, started, machine } = await start({ again: async () => ({ args: ['new'] }) });
  await until(() => backend.status().phase === 'running');
  keepSticks(backend);
  port(machine, true);
  await backend.plugUsb(new Blob());
  const loaded = Promise.withResolvers<void>();
  machine.leaving = loaded.promise;
  machine.running = false;
  machine.words[W.resets] = 1;
  await until(() => backend.status().phase === 'loading');
  const written: Uint8Array[] = [];
  const out = backend.unplugUsb(async (read) => { written.push(await read(0, 512)); });
  loaded.resolve();
  await until(() => started.length === 2);
  const word = (offset: number) => new Uint32Array(started[1]!.memory, REGION + STATE + offset, 1);
  // Stands in for QEMU, which takes what is in the ring.
  const takes = setInterval(() => { word(State.cmd_tail)[0] = word(State.cmd_head)[0]!; }, 5);
  spies.push({ mockRestore: () => clearInterval(takes) });
  await out;
  expect(written).toEqual([JPEG]);
  await rounds();
  const next = started[1]!;
  expect(next.steps).toEqual(['stick', 'clear']);
  const ring = new DataView(next.memory, REGION + COMMANDS);
  for (let i = 0; i < word(State.cmd_head)[0]!; i++) {
    const at = i * AD5M_CMD_RECORD_SIZE;
    if (ring.getUint32(at + Cmd.arg0, true) === Ad5mInput.AD5M_IN_USB_STICK) expect(ring.getUint32(at + Cmd.arg1, true)).toBe(0);
  }
});

test('a restart with other boot files leaves the old machine until what the printer wrote to its stick is read', async () => {
  const { backend, started, machine } = await start({ again: async () => ({ args: ['new'] }) });
  await until(() => backend.status().phase === 'running');
  keepSticks(backend);
  port(machine, true);
  await backend.plugUsb(new Blob());
  const reading = Promise.withResolvers<void>();
  let begun = false;
  const out = backend.unplugUsb(async (read) => {
    begun = true;
    await reading.promise;
    expect(await read(0, 512)).toBe(JPEG);
  });
  port(machine, false);
  await until(() => begun);
  machine.running = false;
  machine.words[W.resets] = 1;
  await rounds();
  expect([machine.steps, machine.ended, started.length]).toEqual([['stick'], false, 1]);
  reading.resolve();
  await out;
  await until(() => started.length === 2);
  expect([machine.steps, machine.ended]).toEqual([['stick', 'clear'], true]);
  await rounds();
  // It is out, and stays out.
  expect(started[1]?.steps).toEqual([]);
});

test('a restart with other boot files keeps the switches, the faults and the trace, and what is set during it', async () => {
  const { backend, started, machine } = await start({ again: async () => ({ args: ['new'] }) });
  await until(() => backend.status().phase === 'running');
  const word = (m: Machine, offset: number) => new Uint32Array(m.memory, REGION + STATE + offset, 1);
  const { AD5M_IN_DOOR_CLOSED: door, AD5M_IN_LID_CLOSED: lid, AD5M_IN_FILAMENT: filament } = Ad5mInput;
  // Its door was opened, perhaps before it was saved.
  word(machine, State.inputs)[0] = lid | filament;
  word(machine, State.faults)[0] = 8;
  backend.send({ op: 'mmioTrace', coreMask: 7 });
  await rounds();
  const loaded = Promise.withResolvers<void>();
  machine.leaving = loaded.promise;
  machine.running = false;
  machine.words[W.resets] = 1;
  await until(() => backend.status().phase === 'loading');
  backend.send({ op: 'input', bit: lid, active: false });
  backend.send({ op: 'fault', bit: 32, on: true });
  // Over by the time the machine runs.
  backend.send({ op: 'touch', x: 1, y: 2, down: true });
  backend.send({ op: 'reset' });
  const shown = () => [backend.snapshot()!.inputs, backend.snapshot()!.faults];
  expect(shown()).toEqual([filament, 40]);
  loaded.resolve();
  await until(() => started.length === 2);
  const next = started[1]!;
  word(next, State.inputs)[0] = door | lid | filament;
  await until(() => word(next, State.cmd_head)[0]! > 0);
  const ring = new DataView(next.memory, REGION + COMMANDS);
  const sent = Array.from({ length: word(next, State.cmd_head)[0]! }, (_, i) => [Cmd.op, Cmd.arg0, Cmd.arg1].map((at) => ring.getUint32(i * AD5M_CMD_RECORD_SIZE + at, true)));
  expect(sent).toEqual([[Op.AD5M_CMD_INPUT, door, 0], [Op.AD5M_CMD_INPUT, lid, 0], [Op.AD5M_CMD_INPUT, filament, 1], [Op.AD5M_CMD_FAULT, 40, 1], [Op.AD5M_CMD_MMIO_TRACE, 7, 0]]);
  await rounds();
  // The new machine has not taken them yet: the door does not shut for a moment.
  expect(shown()).toEqual([filament, 40]);
  word(next, State.inputs)[0] = filament;
  word(next, State.cmd_tail)[0] = sent.length;
  await until(() => shown()[1] === 0);
});

/** With the timers and the clock of the test. */
async function held(work: (step: (ms: number) => Promise<void>) => Promise<void>): Promise<void> {
  jest.useFakeTimers();
  try {
    await work(async (ms) => {
      jest.advanceTimersByTime(ms);
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  } finally {
    for (const b of backends.splice(0)) void b.dispose();
    jest.useRealTimers();
  }
}
const SECOND = 1000;

test('an emulator that stands before its machine runs is told, one that is only slow is not', () => held(async (step) => {
  let o: VmOptions | undefined;
  // As with the fault: QEMU has begun, and nothing more comes.
  spies.push(spyOn(Vm, 'start').mockImplementation((options) => {
    o = options;
    return new Promise(() => {});
  }));
  const backend = new WasmBackend({ moduleUrl: 'none', args: [], resumeFrom: new Uint8Array(1) });
  backends.push(backend);
  void backend.start();
  // The download and the compiler have limits of their own, or none.
  await step(20 * STANDS_MS);
  expect(backend.stands).toBe(false);
  o!.prepare!(new Machine().bridge);
  for (const sign of [() => o!.onFileCall!(), () => o!.onLog!('a line'), () => o!.onDiskRead!(1), () => o!.onDiskLoaded!(1)]) {
    await step(STANDS_MS - 2 * SECOND);
    expect(backend.stands).toBe(false);
    sign();
  }
  await step(STANDS_MS + SECOND);
  expect([backend.stands, backend.status().phase]).toEqual([true, 'loading']);
  // It goes on by itself.
  o!.onFileCall!();
  await step(SECOND);
  expect(backend.stands).toBe(false);
}));

test('the run of a link whose machine never begins is told', () => held(async (step) => {
  const { backend, machine } = await start({ replay: { inputs: [], until: 1_000_000_000n } });
  machine.running = false;
  await step(STANDS_MS + 2 * SECOND);
  expect(backend.stands).toBe(true);
  machine.running = true;
  await step(SECOND);
  expect(backend.stands).toBe(false);
}));

test('a running machine whose clock stands is told; a paused one, and one that waits for its disk, is not', () => held(async (step) => {
  const { backend, machine } = await start({});
  const { words, clocks } = machine;
  await step(SECOND);
  expect(backend.status().phase).toBe('running');
  for (let n = 0; n < 5; n++) {
    clocks[Clock.vtime]! += 1n;
    await step(STANDS_MS - 2 * SECOND);
  }
  expect(backend.stands).toBe(false);
  machine.running = false;
  await step(20 * STANDS_MS);
  expect([backend.stands, backend.status().phase]).toEqual([false, 'paused']);
  // QEMU does not take the order.
  backend.resume();
  await step(STANDS_MS + SECOND);
  expect(backend.stands).toBe(true);
  words[W.ctl] = 0;
  machine.running = true;
  await step(SECOND);
  expect(backend.stands).toBe(false);

  // One slot for reads, asked for, and the one for writes.
  const RING = 40960;
  const ring = new Uint32Array(machine.memory, RING, 16);
  ring[1] = 1;
  words[W.diskAddr] = RING;
  for (const slot of [4, 10]) {
    ring[slot] = 1;
    await step(20 * STANDS_MS);
    expect(backend.stands).toBe(false);
    ring[slot] = 0;
  }
  await step(STANDS_MS + SECOND);
  expect(backend.stands).toBe(true);
}));
