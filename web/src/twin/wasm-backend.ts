// TwinBackend over QEMU running in this tab. Reads the twin region directly
// in the module's shared memory.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { FatRead } from '../disk/fat32';
import type { UsbImage } from '../disk/usb-stick';
import { BridgeFeature, TimeRatio, type VmBridge } from '../vm/bridge';
import { diskAsked } from '../vm/disk-ring';
import { canStoreDisks, clearSticks, lockStick } from '../vm/disk-store';
import type { Moment } from '../disk/changes';
import { type SavedState, Vm, type VmOptions } from '../vm/machine';
import { until } from '../vm/until';
import type {
  BackendStatus, DepositionBatch, MmioEvent, MmioRegion, TwinBackend, TwinCommand,
  TwinSnapshot, UartEvent,
} from './backend';
import { CommandRing, type Input, commandInput, consoleInputs, fingerAfter, liftInputs, type Place } from './command-ring';
import { FastStart, STAGE_KLIPPER } from './fast-start';
import {
  AD5M_MMIO_DESC_SIZE, AD5M_MMIO_REGIONS, AD5M_TWIN_MAGIC, Ad5mFeature, Ad5mInput, Ad5mTwinStateLayout as State,
} from './layout.gen';
import { TwinReader } from './reader';
import { LOOK_MS, Standstill } from './standstill';

const PUMP_MS = 16;
/** QEMU takes inputs and stops on multiples of this virtual time. */
const TICK_NS = 5_000_000n;
/** Slow machines publish their inputs late. */
const USB_LIMIT_MS = 10_000;
/** After a picture of the chamber failed. */
const PICTURE_RETRY_MS = 1000;
/** Builds up to `machine-3` end like this when the printer cuts its supply. Later ones go on, and nothing else ends one without an error. */
const SWITCHED_OFF = 'exit code 0';

class Listeners<T> {
  private readonly set = new Set<(v: T) => void>();
  get size(): number { return this.set.size; }
  add(fn: (v: T) => void): () => void {
    this.set.add(fn);
    return () => { this.set.delete(fn); };
  }
  emit(v: T): void { for (const fn of this.set) fn(v); }
}

/** Inputs for an equal machine from power on, and the tick at which to compare it. */
export interface Replay {
  inputs: readonly Input[];
  until: bigint;
  /** Ticks before `until`, in order, at which to compare as well. */
  checks?: readonly bigint[];
  onCheck?: (state: StateDigest) => void;
}
/** Why a machine cannot be repeated from its inputs. */
export type Obstacle = 'disk' | 'stick' | 'restart' | 'camera';
export interface StateDigest {
  /** Virtual time in ns, on a tick. */
  at: bigint;
  /** SHA-256 in hex over memory, registers and devices. */
  digest: string;
}

/** What differs from one power on to the next. */
export type NextStart = Pick<VmOptions, 'args' | 'files' | 'store'>;

const isOff = (s: TwinSnapshot): boolean => (s.inputs & Ad5mInput.AD5M_IN_SWITCHED_OFF) !== 0;

/** They stay as the visitor leaves them. A new machine starts with all of them closed (plant.c). */
const SWITCHES: readonly number[] = [Ad5mInput.AD5M_IN_DOOR_CLOSED, Ad5mInput.AD5M_IN_LID_CLOSED, Ad5mInput.AD5M_IN_FILAMENT];

/** The same machine after this command, as far as that outlasts a restart. */
function withCommand(s: TwinSnapshot, cmd: TwinCommand): TwinSnapshot {
  const set = (mask: number, bit: number, on: boolean) => (on ? mask | bit : mask & ~bit) >>> 0;
  if (cmd.op === 'fault') return { ...s, faults: set(s.faults, cmd.bit, cmd.on) };
  return cmd.op === 'input' && SWITCHES.includes(cmd.bit) ? { ...s, inputs: set(s.inputs, cmd.bit, cmd.active) } : s;
}

export interface WasmBackendOptions extends Omit<VmOptions, 'onProgress' | 'onExit' | 'signal' | 'prepare'> {
  /** Go through these inputs without waiting, then pause. See replayed(). */
  replay?: Replay;
  /** With resumeFrom: what had entered the machine when it was saved, or why that is not enough to repeat it. */
  before?: readonly Input[] | Obstacle;
  /** With resumeFrom: where a finger was on the display when it was saved. */
  finger?: Place | null;
  /** Report the digest of each part of the machine to onLog. */
  logParts?: boolean;
  /**
   * Asked after each reset: what the machine has to start with if that is not what it was started with, else null. Gets
   * the running machine and its virtual time. The answer makes a new machine, null lets this one go on from its reset.
   */
  again?: (vm: Vm, ranMs: number) => Promise<NextStart | null>;
  /** Skip idle time until klippy is ready, for two virtual minutes at most. setTurbo() ends this. */
  fastBoot?: boolean;
  /**
   * Makes a 640x480 JPEG of the chamber, at most PICTURE_SIZE bytes. Called only when the guest needs one, never twice
   * at a time, and again a second after it rejected.
   */
  chamberPicture?: () => Promise<Uint8Array>;
}

export class WasmBackend implements TwinBackend {
  readonly kind = 'wasm' as const;
  /** Ring records the page was too slow to read. */
  readonly dropped = { deposition: 0, uart: 0, mmio: 0 };

  private options: WasmBackendOptions;
  /** Counts the starts, so that a machine that has ended is not heard any more. */
  private run = 0;
  private resets = 0;
  /** What is in the USB port of `vm`. `writes`: name of the store for what the printer writes, or null. */
  private stick: { image: UsbImage; writes: string | null; vm: Vm } | null = null;
  /** Known after the first stick. */
  private storable = true;
  private freeStick = () => {};
  private turns: Promise<void> = Promise.resolve();
  /** Until the machine that is being saved goes on. */
  private saving: Promise<void> | null = null;
  /** Ends that. */
  private goOn = (): void => {};
  /** The printer has reset itself, and the page looks whether its disk has other boot files now. */
  private restarting = false;
  /** While a stick is on its way out and the page reads from the machine what the printer wrote to it. */
  private pulling: Promise<void> = Promise.resolve();
  private obstacle: Obstacle | null;
  private vm: Vm | null = null;
  private reader: TwinReader | null = null;
  private commands: CommandRing | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** From before QEMU starts until its machine ends. */
  private watch: ReturnType<typeof setInterval> | null = null;
  /** See `stands`. */
  private still = false;
  /** Calls, messages and lines of QEMU, which are all that moves before the machine runs. */
  private heard = 0;
  private st: BackendStatus = { phase: 'idle' };
  private latest: TwinSnapshot | null = null;
  private readonly ratio = new TimeRatio();
  private timeRatio = 0;
  private regions: readonly MmioRegion[] = [];
  private readonly abort = new AbortController();
  private starting: Promise<void> = Promise.resolve();
  private get disposed(): boolean { return this.abort.signal.aborted; }
  private input: Uint8Array[] = [];
  private booting: boolean;
  private fastStart = new FastStart();
  private pictureBusy = false;
  private replaying: boolean;
  /** This machine took the place of another, and has not got the switches and faults of `latest` yet. */
  private renewed = false;
  /** Of the last mmioTrace. */
  private traced = 0;
  /** The machine is stopped for a digest. */
  private holding = false;
  private readonly replayDone = Promise.withResolvers<StateDigest>();

  private readonly statusL = new Listeners<BackendStatus>();
  private readonly depL = new Listeners<DepositionBatch>();
  private readonly uartL = new Listeners<readonly UartEvent[]>();
  private readonly mmioL = new Listeners<readonly MmioEvent[]>();
  private readonly consoleL = new Listeners<Uint8Array>();

  constructor(options: WasmBackendOptions) {
    this.options = options;
    this.booting = options.fastBoot === true && !options.resumeFrom && !options.replay;
    this.replaying = options.replay !== undefined;
    this.obstacle = typeof options.before === 'string' ? options.before : null;
    // Without a replay nobody waits for it.
    this.replayDone.promise.catch(() => {});
  }

  status(): BackendStatus { return this.st; }
  onStatus(fn: (s: BackendStatus) => void): () => void { return this.statusL.add(fn); }

  private setStatus(s: BackendStatus): void {
    this.st = s;
    this.statusL.emit(s);
  }

  start(): Promise<void> {
    if (this.st.phase === 'idle' && !this.disposed) this.starting = this.load();
    return this.starting;
  }

  private async load(): Promise<void> {
    const run = ++this.run;
    this.setStatus({ phase: 'loading', label: 'Starting the emulator', done: 0, total: 1 });
    try {
      const vm = await Vm.start({
        ...this.options,
        ...this.listeners(),
        onProgress: (label, done, total) => this.setStatus({ phase: 'loading', label, done, total }),
        prepare: (b) => {
          if (this.options.replay) b.stopAt(TICK_NS, false);
          if (this.options.logParts) b.logParts();
          // Changes nothing in the machine until a picture is put.
          if (this.options.chamberPicture) b.setLivePictures(true);
          if (run === this.run && !this.disposed) this.watchOver(b);
        },
        signal: this.abort.signal,
        onExit: (reason) => {
          if (run !== this.run) return;
          this.fail(this.options.resumeFrom && this.st.phase === 'loading'
            ? 'The saved state does not fit this version of the emulator. Start the printer again.'
            : reason === SWITCHED_OFF ? 'The printer has switched itself off. It was saved in the emulator of an earlier release, which ends with that.'
            : `The emulator stopped by itself: ${reason}`);
        },
      });
      if (this.disposed) { await vm.dispose(); return; }
      this.vm = vm;
      // It ended meanwhile, for example because its disk cannot be opened.
      if (this.status().phase === 'error') return;
      this.resets = 0;
      if (this.booting || this.options.replay) vm.bridge.setTurbo(true);
      this.timer = setInterval(() => this.pump(), PUMP_MS);
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e));
    }
  }

  /** Whether nothing of the emulator moves any more, although it should. Ends if it goes on by itself. */
  get stands(): boolean { return this.still; }

  /** Those of the options, which also show that something moves. */
  private listeners(): Pick<VmOptions, 'onFileCall' | 'onLog' | 'onDiskRead' | 'onDiskLoaded' | 'onDiskStored'> {
    const { onLog, onDiskRead, onDiskLoaded, onDiskStored } = this.options;
    return {
      onFileCall: () => { this.heard++; },
      onLog: (line) => { this.heard++; onLog?.(line); },
      onDiskRead: (bytes) => { this.heard++; onDiskRead?.(bytes); },
      onDiskLoaded: (bytes) => { this.heard++; onDiskLoaded?.(bytes); },
      onDiskStored: (bytes) => { this.heard++; onDiskStored?.(bytes); },
    };
  }

  private watchOver(bridge: VmBridge): void {
    this.endWatch();
    const standstill = new Standstill();
    let begun = false;
    this.watch = setInterval(() => {
      // A worker can wait for the network, for the visitor or for a slow disk.
      const asked = [bridge.diskAddress, bridge.usbAddress].some((ring) => ring !== 0 && diskAsked(bridge.memory, ring));
      // The repeated run of a link is no longer `loading` before its machine runs, and is not paused then.
      begun ||= bridge.running || bridge.vtimeNs > 0n;
      const due = (!begun || this.st.phase === 'loading' || bridge.running || bridge.orderWaits) && !asked;
      this.still = standstill.look({ now: performance.now(), visible: globalThis.document?.visibilityState !== 'hidden', due, signs: `${bridge.signs},${this.heard}` });
    }, LOOK_MS);
  }

  private endWatch(): void {
    if (this.watch !== null) clearInterval(this.watch);
    this.watch = null;
    this.still = false;
  }

  private fail(message: string): void {
    this.endWatch();
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (!this.disposed && this.st.phase !== 'error') this.setStatus({ phase: 'error', message });
  }

  private pump(): void {
    const vm = this.vm;
    if (!vm) return;
    this.lookForReset();
    const out = vm.bridge.readConsole();
    if (out) this.consoleL.emit(out);
    this.flushInput(vm);

    // Before the status, whose listeners ask for the features.
    const r = this.reader ?? this.openRegion(vm);
    this.commands?.pump();
    if (this.replaying) this.stepReplay(vm);

    // The short stops for a digest or for more inputs are not shown.
    const phase = vm.bridge.running || this.holding || this.restarting || this.replaying ? 'running' : 'paused';
    if (this.st.phase === 'loading' ? phase === 'running' : this.st.phase !== phase) {
      this.ratio.reset();
      this.setStatus({ phase });
    }
    this.timeRatio = this.ratio.update(vm.bridge.vtimeNs, performance.now());
    // The state of a digest, and that at the end of a replay, are those without a picture.
    const still = this.replaying || this.holding || this.restarting || !vm.bridge.running;
    if (vm.bridge.pictureWanted && !this.pictureBusy && !still) void this.takePicture(vm);

    if (!r) return;
    const s = r.readSnapshot();
    if (this.renewed && this.commands?.idle) this.renewed = false;
    if (s && !this.renewed) {
      this.latest = { ...s, timeRatio: this.timeRatio };
      if (this.booting && (isOff(s) || this.fastStart.over(s.bootStage, s.vtimeNs))) this.setTurbo(false);
    }
    const dep = r.drainDeposition();
    this.dropped.deposition += dep.dropped;
    if (dep.items.count > 0) this.depL.emit(dep.items);
    const uart = r.drainUart();
    this.dropped.uart += uart.dropped;
    if (uart.items.length > 0) this.uartL.emit(uart.items);
    const mmio = r.drainMmio();
    this.dropped.mmio += mmio.dropped;
    if (mmio.items.length > 0) this.mmioL.emit(mmio.items);
  }

  /** The header's magic is written last, once the machine exists. */
  private openRegion(vm: Vm): TwinReader | null {
    const base = vm.twinAddress();
    const memory = vm.bridge.memory;
    if (!base || Atomics.load(new Int32Array(memory, base, 1), 0) >>> 0 !== AD5M_TWIN_MAGIC) return null;
    try {
      this.reader = new TwinReader(memory, base);
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e));
      return null;
    }
    const h = this.reader.header;
    this.commands = new CommandRing(memory, base, h.offState, h.offCmdRing);
    if (this.options.replay) this.commands.push(...this.options.replay.inputs);
    // That finger is long gone. As inputs, so that a link repeats them.
    else if (this.options.finger) this.commands.push(...liftInputs(this.options.finger));
    else if (this.renewed && this.latest) this.commands.push(...this.standing(this.latest));
    return this.reader;
  }

  /** What a new machine has to be told to be like the one before. */
  private standing({ inputs, faults }: TwinSnapshot): Input[] {
    const all: TwinCommand[] = SWITCHES.map((bit) => ({ op: 'input', bit, active: (inputs & bit) !== 0 }));
    if (faults !== 0) all.push({ op: 'fault', bit: faults, on: true });
    if (this.traced !== 0) all.push({ op: 'mmioTrace', coreMask: this.traced });
    return all.map(commandInput);
  }

  private async takePicture(vm: Vm): Promise<void> {
    const make = this.options.chamberPicture;
    if (!make) return;
    this.pictureBusy = true;
    try {
      const jpeg = await make();
      if (this.vm === vm) {
        vm.bridge.putPicture(jpeg);
        this.obstacle ??= 'camera';
      }
    } catch (e) {
      console.warn('No picture of the chamber:', e);
      await new Promise((r) => setTimeout(r, PICTURE_RETRY_MS));
    }
    this.pictureBusy = false;
  }

  /** The machine stops one tick before an input that found no room in the ring. */
  private stepReplay(vm: Vm): void {
    const { bridge } = vm;
    const { until, checks = [], onCheck } = this.options.replay ?? { until: 0n };
    if (bridge.stopPending || !this.commands) return;
    const { ns, digest } = bridge.stopped;
    if (digest && ns < until) onCheck?.({ at: ns, digest });
    if (ns >= until) {
      this.replaying = false;
      this.booting = this.options.fastBoot === true && (this.latest?.bootStage ?? 0) < STAGE_KLIPPER;
      if (!this.booting) bridge.setTurbo(false);
      if (digest) this.replayDone.resolve({ at: ns, digest });
      else this.replayDone.reject(new Error('QEMU could not compare the state'));
      return;
    }
    const next = this.commands.waitingFrom;
    const goal = checks.find((t) => t > ns) ?? until;
    const stop = next !== null && next <= goal ? next - TICK_NS : goal;
    bridge.stopAt(stop, stop === goal);
    bridge.resume();
  }

  /** It takes no input and no stick until the replay is over. */
  get repeats(): boolean { return this.replaying; }

  /** Settles when the replay has reached its end. The machine is paused then. */
  replayed(): Promise<StateDigest> { return this.replayDone.promise; }

  /** What has entered the machine since power on, with virtual times. */
  inputs(): readonly Input[] {
    this.commands?.pump();
    const { before } = this.options;
    return [...(typeof before === 'object' ? before : []), ...(this.commands?.taken ?? [])];
  }

  /** Where a finger is on the display, or null. */
  get finger(): Place | null {
    this.commands?.pump();
    const now = fingerAfter(this.commands?.taken ?? []);
    return now === undefined ? this.options.finger ?? null : now;
  }

  /** What has entered the machine if an equal one can be made from that, else why not. */
  history(): readonly Input[] | Obstacle { return this.obstacle ?? this.inputs(); }

  /** Digest of the state at the next tick. The machine goes on after it. */
  digest(): Promise<StateDigest> {
    return this.inTurn(() => this.takeDigest());
  }

  private async takeDigest(): Promise<StateDigest> {
    const vm = this.vm;
    if (!vm || this.replaying || this.holding) throw new Error('The printer is not ready');
    const { bridge } = vm;
    const wasRunning = bridge.running;
    this.holding = true;
    try {
      bridge.stopAt(TICK_NS, true);
      if (!wasRunning) bridge.resume();
      while (bridge.stopPending) {
        await new Promise((r) => setTimeout(r, PUMP_MS));
        if (this.vm !== vm) throw new Error('The printer has stopped');
      }
      const { ns, digest } = bridge.stopped;
      if (wasRunning) bridge.resume();
      if (!digest) throw new Error('QEMU could not compute the digest');
      return { at: ns, digest };
    } finally {
      this.holding = false;
    }
  }

  private flushInput(vm: Vm): void {
    if (this.commands) {
      for (const bytes of this.input) this.commands.push(...consoleInputs(bytes));
      this.input = [];
      return;
    }
    // Which machine it is shows before its first instruction.
    if (vm.bridge.vtimeNs === 0n) return;
    for (let next = this.input[0]; next; next = this.input[0]) {
      const n = vm.bridge.writeConsole(next);
      if (n < next.length) {
        this.input[0] = next.subarray(n);
        return;
      }
      this.input.shift();
    }
  }

  private lookForReset(): void {
    const { vm } = this;
    if (vm && vm.bridge.resets !== this.resets && !vm.bridge.running) void this.afterReset(vm);
  }

  private async afterReset(vm: Vm): Promise<void> {
    this.resets = vm.bridge.resets;
    this.fastStart = new FastStart();
    if (this.options.fastBoot && !this.replaying) {
      this.booting = true;
      vm.bridge.setTurbo(true);
    }
    this.restarting = true;
    try {
      await this.saving;
      const s = this.reader?.readSnapshot();
      // One that has switched itself off starts later, with another reset.
      const next = s && isOff(s) ? null : await this.options.again?.(vm, Number(vm.bridge.vtimeNs / 1_000_000n)) ?? null;
      // What the printer wrote to a stick can only be read from this machine.
      if (next) await this.pulling;
      if (this.vm !== vm || this.st.phase === 'error') return;
      if (next) await this.renew(vm, next);
      else vm.bridge.resume();
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e));
    } finally {
      this.restarting = false;
    }
  }

  /** Another machine in place of this one, with the disk as it is. */
  private async renew(vm: Vm, next: NextStart): Promise<void> {
    this.run++;
    // A replay has one machine from power on.
    this.obstacle ??= 'restart';
    this.renewed = true;
    this.vm = null;
    this.endWatch();
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.reader = null;
    this.commands = null;
    this.input = [];
    this.regions = [];
    this.setStatus({ phase: 'loading', label: 'The printer restarts', done: 0, total: 1 });
    const { resumeFrom: _state, replay: _replay, before: _before, finger: _finger, ...rest } = this.options;
    this.options = { ...rest, ...next };
    this.starting = vm.dispose().then(() => (this.disposed ? undefined : this.load()));
    await this.starting;
    const { stick } = this;
    if (!stick) return;
    // Still in the port. The new machine takes commands once it runs.
    const off = this.onStatus((s) => {
      if (s.phase === 'loading') return;
      off();
      // The visitor may have taken it out during the restart.
      if (s.phase === 'running') void this.inTurn(async () => { if (this.stick === stick) await this.insert(stick.image, stick.writes); })
        .catch((e: unknown) => console.warn('The USB stick is out after the restart:', e));
    });
  }

  pause(): void { this.vm?.bridge.pause(); }
  resume(): void {
    // After a restart it goes on by itself, perhaps as another machine.
    if (!this.restarting) this.vm?.bridge.resume();
    this.goOn();
  }
  /**
   * The paused machine, for the resumeFrom option of a later start. A stick on its way into the port or out of it comes
   * first, and one that is moved after this waits for resume(), which has to follow also when this rejects.
   */
  saveState(): Promise<SavedState> {
    return new Promise((saved, failed) => {
      this.inTurn(async () => {
        const { vm } = this;
        if (!vm) throw new Error('The printer is not running');
        const { resets } = vm.bridge;
        this.saving = new Promise<void>((r) => { this.goOn = r; });
        await vm.saveState().then((state) => {
          // Its boot files may be older than those on its disk.
          if (vm.bridge.resets !== resets) throw new Error('it restarted in this moment. Save it again');
          saved(state);
        }).catch(failed);
        await this.saving;
        this.saving = null;
        await until(() => {
          this.pump();
          return this.st.phase !== 'paused';
        }, USB_LIMIT_MS, PUMP_MS);
      }).catch(failed);
    });
  }
  /** See the methods of Vm. */
  releaseDisk(kept: Moment | null): void { this.vm?.releaseDisk(kept); }
  retryDisk(): void { this.vm?.retryDisk(); }
  /** Plug in a USB stick with this image. Rejects if the printer does not take it. Waits while the printer restarts. */
  plugUsb(image: UsbImage | Blob, mark: string = crypto.randomUUID()): Promise<void> {
    return this.inTurn(() => this.insert(image instanceof Blob ? { blob: image, size: image.size } : image, mark, true));
  }

  /** Changes of the port, saves and digests: each stops the machine or needs it to run. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.turns.then(async () => {
      this.lookForReset();
      while (this.restarting || this.st.phase === 'loading') await new Promise((r) => setTimeout(r, PUMP_MS));
      return work();
    });
    this.turns = mine.then(() => {}, () => {});
    return mine;
  }

  /** `writes`: where the writes go, by the mark of the stick. Not `fresh`: it was in the port before a restart of the printer. */
  private async insert(image: UsbImage, writes: string | null, fresh = false): Promise<void> {
    const vm = this.running();
    if (this.replaying) throw new Error('The printer is not ready');
    if (fresh) {
      await clearSticks();
      this.storable = await canStoreDisks();
    }
    const store = this.keepsUsb ? writes : null;
    if (fresh && store !== null) this.freeStick = await lockStick(store);
    this.hold(vm, image, store);
    this.obstacle ??= 'stick';
    this.send({ op: 'input', bit: Ad5mInput.AD5M_IN_USB_STICK, active: true });
    if (await this.waitUsb(true)) {
      this.stick = { image, writes: store, vm };
      return;
    }
    await this.pullOut();
    throw new Error('The USB stick could not be plugged in');
  }

  private hold(vm: Vm, image: UsbImage, store: string | null): void {
    vm.setUsbImage(image, store === null ? undefined : { id: store, size: image.size, kept: null });
  }

  /** Whether this build takes { op: 'reset' } and carries an update through. Known once it runs. */
  get canRestart(): boolean {
    const r = this.reader;
    return r !== null && (r.view.getUint32(r.header.offState + State.features, true) & Ad5mFeature.AD5M_FEATURE_RESTART) !== 0;
  }

  /** Whether this build hands over what the printer writes to a stick, and this window can store it. Known once it runs. */
  get keepsUsb(): boolean {
    return this.storable && this.vm !== null && (this.vm.bridge.features & BridgeFeature.usbStores) !== 0;
  }

  /** Settles when nothing reads the image any more. `used` gets a reader of the stick as the printer left it, if that is kept. */
  unplugUsb(used?: (read: FatRead) => Promise<void>): Promise<void> {
    return this.inTurn(() => {
      const out = this.pullOut(used);
      this.pulling = out.catch(() => {});
      return out;
    });
  }

  private async pullOut(used?: (read: FatRead) => Promise<void>): Promise<void> {
    const vm = this.running();
    this.send({ op: 'input', bit: Ad5mInput.AD5M_IN_USB_STICK, active: false });
    if (!await this.waitUsb(false)) throw new Error('The USB stick could not be unplugged');
    const { stick } = this;
    try {
      // The printer restarted as another machine, which did not get the stick yet.
      if (used && stick && stick.vm !== vm) this.hold(vm, stick.image, stick.writes);
      if (stick?.writes != null) await used?.((offset, length) => vm.readUsb(offset, length));
    } finally {
      this.stick = null;
      await vm.clearUsbImage();
      this.freeStick();
      await clearSticks();
    }
  }

  /** The printer has read or written something new on the stick within the last `ms`. */
  usbUsed(ms: number): boolean {
    return this.vm !== null && performance.now() - this.vm.usbReadAt < ms;
  }

  private running(): Vm {
    if (!this.vm || this.st.phase !== 'running') throw new Error('The printer is not running');
    return this.vm;
  }

  private waitUsb(plugged: boolean): Promise<boolean> {
    return until(() => {
      // The timer that reads the machine can be as late as this one.
      this.pump();
      const inputs = this.latest?.inputs ?? 0;
      return ((inputs & Ad5mInput.AD5M_IN_USB_STICK) !== 0) === plugged && this.vm?.bridge.usbOpen === plugged;
    }, USB_LIMIT_MS, PUMP_MS);
  }

  /** Let idle time pass without waiting, to shorten the boot. */
  setTurbo(on: boolean): void {
    this.booting = false;
    this.vm?.bridge.setTurbo(on);
  }

  /** Virtual time, host time spent running and guest instructions. */
  clocks(): { vtimeS: number; rtimeS: number; instructions: number } | null {
    const b = this.vm?.bridge;
    if (!b) return null;
    return {
      vtimeS: Number(b.vtimeNs) / 1e9, rtimeS: Number(b.rtimeNs) / 1e9,
      instructions: Number(b.icount),
    };
  }

  /** Settles when the machine has stopped and no longer reads its disk. */
  async dispose(): Promise<void> {
    this.abort.abort();
    this.endWatch();
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    const vm = this.vm;
    this.vm = null;
    this.reader = null;
    this.commands = null;
    this.setStatus({ phase: 'idle' });
    this.goOn();
    await this.starting;
    await vm?.dispose();
    this.freeStick();
  }

  snapshot(): TwinSnapshot | null { return this.latest; }
  framebuffer(): Uint8ClampedArray | null { return this.reader?.framebuffer() ?? null; }

  onDeposition(fn: (batch: DepositionBatch) => void): () => void { return this.depL.add(fn); }
  onUart(fn: (events: readonly UartEvent[]) => void): () => void { return this.uartL.add(fn); }
  onMmio(fn: (events: readonly MmioEvent[]) => void): () => void { return this.mmioL.add(fn); }
  onConsole(fn: (bytes: Uint8Array) => void): () => void { return this.consoleL.add(fn); }

  mmioRegions(): readonly MmioRegion[] {
    const r = this.reader;
    if (!r || this.regions.length > 0) return this.regions;
    // A copy, because TextDecoder refuses shared memory.
    const end = r.base + r.header.offMmioDesc + AD5M_MMIO_REGIONS * AD5M_MMIO_DESC_SIZE;
    const copy = new Uint8Array(end - r.base);
    copy.set(r.bytes.subarray(0, copy.length));
    const regions = new TwinReader(copy.buffer).mmioRegions();
    // Devices add their rows until the machine starts.
    if ((this.latest?.vtimeNs ?? 0n) > 0n) this.regions = regions;
    return regions;
  }
  mmioCounts(): Uint32Array | null { return this.reader?.mmioCounts() ?? null; }
  dramHeat(): Uint8Array | null { return this.reader?.dramHeat() ?? null; }

  /** Ignored during a replay, which it would change. While a new machine is made, only what lasts counts. */
  send(cmd: TwinCommand): void {
    if (this.replaying) return;
    if (cmd.op === 'mmioTrace') this.traced = cmd.coreMask;
    if (this.commands) this.commands.push(commandInput(cmd));
    else if (this.latest) this.latest = withCommand(this.latest, cmd);
  }
  consoleInput(bytes: Uint8Array): void {
    if (this.replaying) return;
    this.input.push(bytes.slice());
    if (this.vm) this.flushInput(this.vm);
  }
}
