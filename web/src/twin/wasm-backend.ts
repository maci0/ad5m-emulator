// TwinBackend over QEMU running in this tab. Reads the twin region directly
// in the module's shared memory.
// SPDX-License-Identifier: GPL-2.0-or-later

import { TimeRatio } from '../vm/bridge';
import { Vm, type VmOptions } from '../vm/machine';
import type {
  BackendStatus, DepositionBatch, MmioEvent, MmioRegion, TwinBackend, TwinCommand,
  TwinSnapshot, UartEvent,
} from './backend';
import {
  AD5M_CMD_RECORD_SIZE, AD5M_CMD_RING_LEN, AD5M_MMIO_DESC_SIZE, AD5M_MMIO_REGIONS,
  AD5M_TWIN_MAGIC, Ad5mCmdOp, Ad5mCmdRecordLayout as Cmd, Ad5mInput, Ad5mTwinStateLayout as State,
} from './layout.gen';
import { TwinReader } from './reader';

const PUMP_MS = 16;
/** Slow machines publish their inputs late. */
const USB_LIMIT_MS = 10_000;
/** After a picture of the chamber failed. */
const PICTURE_RETRY_MS = 1000;
/** Boot stage "both controllers configured", and the virtual time klippy needs from there until it is ready. */
const STAGE_KLIPPER = 7;
const READY_NS = 5_000_000_000n;

/** Appends to the region's command ring; the page is its only producer. */
export class CommandRing {
  private readonly view: DataView;
  private readonly head: Int32Array;
  private readonly tail: Int32Array;
  private readonly offset: number;

  constructor(memory: ArrayBufferLike, base: number, offState: number, offCmdRing: number) {
    this.view = new DataView(memory, base);
    this.head = new Int32Array(memory, base + offState + State.cmd_head, 1);
    this.tail = new Int32Array(memory, base + offState + State.cmd_tail, 1);
    this.offset = offCmdRing;
  }

  /** Returns false if the ring is full. */
  push(cmd: TwinCommand): boolean {
    const head = Atomics.load(this.head, 0) >>> 0;
    if (((head - Atomics.load(this.tail, 0)) >>> 0) >= AD5M_CMD_RING_LEN) return false;
    const at = this.offset + (head % AD5M_CMD_RING_LEN) * AD5M_CMD_RECORD_SIZE;
    const put = (op: number, args: readonly number[], floats: readonly number[] = []) => {
      const v = this.view;
      v.setUint32(at + Cmd.op, op, true);
      v.setUint32(at + Cmd.arg0, args[0] ?? 0, true);
      v.setUint32(at + Cmd.arg1, args[1] ?? 0, true);
      v.setUint32(at + Cmd.arg2, args[2] ?? 0, true);
      v.setFloat32(at + Cmd.farg0, floats[0] ?? 0, true);
      v.setFloat32(at + Cmd.farg1, floats[1] ?? 0, true);
    };
    switch (cmd.op) {
      case 'touch': put(Ad5mCmdOp.AD5M_CMD_TOUCH, [cmd.x, cmd.y, cmd.down ? 1 : 0]); break;
      case 'fault': put(Ad5mCmdOp.AD5M_CMD_FAULT, [cmd.bit, cmd.on ? 1 : 0]); break;
      case 'input': put(Ad5mCmdOp.AD5M_CMD_INPUT, [cmd.bit, cmd.active ? 1 : 0]); break;
      case 'ambient': put(Ad5mCmdOp.AD5M_CMD_AMBIENT, [], [cmd.celsius]); break;
      case 'bedTilt': put(Ad5mCmdOp.AD5M_CMD_BED_TILT, [], [cmd.xMm, cmd.yMm]); break;
      case 'mmioTrace': put(Ad5mCmdOp.AD5M_CMD_MMIO_TRACE, [cmd.coreMask]); break;
    }
    Atomics.store(this.head, 0, (head + 1) | 0);
    return true;
  }
}

class Listeners<T> {
  private readonly set = new Set<(v: T) => void>();
  get size(): number { return this.set.size; }
  add(fn: (v: T) => void): () => void {
    this.set.add(fn);
    return () => { this.set.delete(fn); };
  }
  emit(v: T): void { for (const fn of this.set) fn(v); }
}

export interface WasmBackendOptions extends Omit<VmOptions, 'onProgress' | 'onExit' | 'signal'> {
  /** Skip idle time until klippy is ready. setTurbo() ends this. */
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

  private readonly options: WasmBackendOptions;
  private vm: Vm | null = null;
  private reader: TwinReader | null = null;
  private commands: CommandRing | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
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
  private readyAt: bigint | null = null;
  private pictureBusy = false;

  private readonly statusL = new Listeners<BackendStatus>();
  private readonly depL = new Listeners<DepositionBatch>();
  private readonly uartL = new Listeners<readonly UartEvent[]>();
  private readonly mmioL = new Listeners<readonly MmioEvent[]>();
  private readonly consoleL = new Listeners<Uint8Array>();

  constructor(options: WasmBackendOptions) {
    this.options = options;
    this.booting = options.fastBoot === true && !options.resumeFrom;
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
    this.setStatus({ phase: 'loading', label: 'Loading QEMU', done: 0, total: 1 });
    try {
      const vm = await Vm.start({
        ...this.options,
        onProgress: (label, done, total) => this.setStatus({ phase: 'loading', label, done, total }),
        signal: this.abort.signal,
        onExit: (reason) => this.fail(this.options.resumeFrom && this.st.phase === 'loading'
          ? 'The saved machine does not fit this version of the emulator. Start the printer again.'
          : `QEMU ended: ${reason}`),
      });
      if (this.disposed) { await vm.dispose(); return; }
      this.vm = vm;
      if (this.booting) vm.bridge.setTurbo(true);
      this.timer = setInterval(() => this.pump(), PUMP_MS);
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e));
    }
  }

  private fail(message: string): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (!this.disposed && this.st.phase !== 'error') this.setStatus({ phase: 'error', message });
  }

  private pump(): void {
    const vm = this.vm;
    if (!vm) return;
    const out = vm.bridge.readConsole();
    if (out) this.consoleL.emit(out);
    this.flushInput(vm);

    const phase = vm.bridge.running ? 'running' : 'paused';
    if (this.st.phase === 'loading' ? phase === 'running' : this.st.phase !== phase) {
      this.ratio.reset();
      this.setStatus({ phase });
    }
    this.timeRatio = this.ratio.update(vm.bridge.vtimeNs, performance.now());
    if (vm.bridge.pictureWanted && !this.pictureBusy) void this.takePicture(vm);

    const r = this.reader ?? this.openRegion(vm);
    if (!r) return;
    const s = r.readSnapshot();
    if (s) {
      this.latest = { ...s, timeRatio: this.timeRatio };
      if (this.booting && s.bootStage >= STAGE_KLIPPER) {
        this.readyAt ??= s.vtimeNs + READY_NS;
        if (s.vtimeNs >= this.readyAt) this.setTurbo(false);
      }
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
    return this.reader;
  }

  private async takePicture(vm: Vm): Promise<void> {
    const make = this.options.chamberPicture;
    if (!make) return;
    this.pictureBusy = true;
    try {
      const jpeg = await make();
      if (this.vm === vm) vm.bridge.putPicture(jpeg);
    } catch (e) {
      console.warn('No picture of the chamber:', e);
      await new Promise((r) => setTimeout(r, PICTURE_RETRY_MS));
    }
    this.pictureBusy = false;
  }

  private flushInput(vm: Vm): void {
    for (let next = this.input[0]; next; next = this.input[0]) {
      const n = vm.bridge.writeConsole(next);
      if (n < next.length) {
        this.input[0] = next.subarray(n);
        return;
      }
      this.input.shift();
    }
  }

  pause(): void { this.vm?.bridge.pause(); }
  resume(): void { this.vm?.bridge.resume(); }
  /** The paused machine, for the resumeFrom option of a later start. */
  async saveState(): Promise<Uint8Array> {
    if (!this.vm) throw new Error('The machine is not running');
    return this.vm.saveState();
  }
  /** Plug in a USB stick with this image. Rejects if the printer does not take it. */
  async plugUsb(blob: Blob): Promise<void> {
    const vm = this.running();
    vm.setUsbImage(blob);
    this.send({ op: 'input', bit: Ad5mInput.AD5M_IN_USB_STICK, active: true });
    if (await this.waitUsb(true)) return;
    await this.unplugUsb();
    throw new Error('The USB stick could not be plugged in');
  }

  /** Settles when nothing reads the image any more. */
  async unplugUsb(): Promise<void> {
    const vm = this.running();
    this.send({ op: 'input', bit: Ad5mInput.AD5M_IN_USB_STICK, active: false });
    if (!await this.waitUsb(false)) throw new Error('The USB stick could not be unplugged');
    await vm.clearUsbImage();
  }

  private running(): Vm {
    if (!this.vm || this.st.phase !== 'running') throw new Error('The machine is not running');
    return this.vm;
  }

  private async waitUsb(plugged: boolean): Promise<boolean> {
    for (const end = performance.now() + USB_LIMIT_MS; performance.now() < end;) {
      const inputs = this.latest?.inputs ?? 0;
      if (((inputs & Ad5mInput.AD5M_IN_USB_STICK) !== 0) === plugged && this.vm?.bridge.usbOpen === plugged) return true;
      await new Promise((r) => setTimeout(r, PUMP_MS));
    }
    return false;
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
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    const vm = this.vm;
    this.vm = null;
    this.reader = null;
    this.commands = null;
    this.setStatus({ phase: 'idle' });
    await this.starting;
    await vm?.dispose();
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

  send(cmd: TwinCommand): void {
    if (this.commands && !this.commands.push(cmd)) console.warn('twin command ring is full');
  }
  consoleInput(bytes: Uint8Array): void {
    this.input.push(bytes.slice());
    if (this.vm) this.flushInput(this.vm);
  }
}
