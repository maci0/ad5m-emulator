// Client of struct WasmBridge (qemu include/system/wasm-bridge.h): console
// rings, run control and clocks in the module's shared memory.
// SPDX-License-Identifier: GPL-2.0-or-later

const MAGIC = 0x31524257; // "WBR1"

/** Word indices into struct WasmBridge. */
export const BridgeWord = {
  magic: 0, pollSeq: 1, ctl: 2, running: 3, turbo: 4,
  inHead: 5, inTail: 6, inAddr: 7, inSize: 8,
  outHead: 9, outAddr: 10, outSize: 11, twinAddr: 12, diskAddr: 13,
  save: 20, usbAddr: 21, camera: 24, cameraAddr: 25, cameraLen: 26, cameraLive: 27,
  digest: 32, digestLog: 33, diskStores: 50, resets: 51,
  /** Only with BridgeFeature.usbStores: earlier builds have other memory there. */
  usbStores: 52,
} as const;
/** Indices in 64-bit units. */
const Bridge64 = { vtimeNs: 7, rtimeNs: 8, icount: 9, usbSize: 11, stopAtNs: 14, stoppedNs: 15 } as const;
const DIGEST_TEXT = 136;
export const BRIDGE_SIZE = 216;
/** Bits of _wasm_bridge_features(). Builds without that function have none. */
export const BridgeFeature = { usbStores: 1, usbSave: 2 } as const;
const Digest = { none: 0, wanted: 1, done: 2 } as const;

const Ctl = { pause: 1, resume: 2, quit: 3, save: 4 } as const;
const Camera = { wanted: 1, ready: 2 } as const;
/** Largest picture the camera takes. */
export const PICTURE_SIZE = 614_400;
export const STATE_FILE = '/vmstate';

export class VmBridge {
  /** Values of BridgeWord.save. */
  private static readonly SAVE = ['idle', 'running', 'done', 'failed'] as const;
  readonly memory: ArrayBufferLike;
  readonly address: number;
  private readonly words: Int32Array;
  private readonly clocks: BigInt64Array;
  private readonly all: Int32Array;
  private outTail = 0;
  /** Console bytes lost because the page did not read in time. */
  consoleDropped = 0;

  /** `features`: what _wasm_bridge_features() of the module returns, 0 without it. */
  constructor(memory: ArrayBufferLike, address: number, readonly features = 0) {
    this.memory = memory;
    this.address = address;
    this.words = new Int32Array(memory, address, BRIDGE_SIZE / 4);
    this.clocks = new BigInt64Array(memory, address, BRIDGE_SIZE / 8);
    this.all = new Int32Array(memory);
    if (this.word(BridgeWord.magic) !== MAGIC) throw new Error('No QEMU bridge at this address');
  }

  private word(i: number): number {
    return Atomics.load(this.words, i) >>> 0;
  }

  private clock(i: number): bigint {
    return BigInt.asUintN(64, Atomics.load(this.clocks, i));
  }

  /** Make the QEMU main loop look at the fields the page wrote. */
  private wake(): void {
    const i = this.word(BridgeWord.pollSeq) >>> 2;
    Atomics.add(this.all, i, 1);
    Atomics.notify(this.all, i);
  }

  get running(): boolean { return this.word(BridgeWord.running) !== 0; }
  get twinAddress(): number { return this.word(BridgeWord.twinAddr); }
  get diskAddress(): number { return this.word(BridgeWord.diskAddr); }
  get usbAddress(): number { return this.word(BridgeWord.usbAddr); }
  /** How often the machine was reset since QEMU began. It pauses after each. */
  get resets(): number { return this.word(BridgeWord.resets); }
  /** Before QEMU starts: the disk worker takes writes. */
  setDiskStores(): void { Atomics.store(this.words, BridgeWord.diskStores, 1); }
  /** While QEMU has the image of the USB stick open. */
  get usbOpen(): boolean { return this.word(BridgeWord.usbAddr) !== 0; }
  /** Size of the image that the next plug-in opens, 0 for none. */
  setUsbSize(bytes: number): void { Atomics.store(this.clocks, Bridge64.usbSize, BigInt(bytes)); }
  /**
   * From the next plug-in on: whether the worker of the stick takes its writes, or QEMU keeps them until the unplug.
   * Once usbOpen is false again, the worker has answered all of them.
   */
  setUsbStores(on: boolean): void {
    if ((this.features & BridgeFeature.usbStores) !== 0) Atomics.store(this.words, BridgeWord.usbStores, on ? 1 : 0);
    else if (on) throw new Error('This emulator keeps the writes to the stick');
  }
  /** Virtual time, updated by QEMU at least every 100 ms. */
  get vtimeNs(): bigint { return this.clock(Bridge64.vtimeNs); }
  /** Host time during which the machine ran. */
  get rtimeNs(): bigint { return this.clock(Bridge64.rtimeNs); }
  /** Guest instructions executed; 0 without -icount. */
  get icount(): bigint { return this.clock(Bridge64.icount); }

  /** QEMU has not taken the last pause(), resume(), quit() or save() yet. Its main loop looks at least every 100 ms. */
  get orderWaits(): boolean { return this.word(BridgeWord.ctl) !== 0; }
  /** Changes when anything of the machine has moved. */
  get signs(): string {
    return [BridgeWord.running, BridgeWord.ctl, BridgeWord.save, BridgeWord.digest, BridgeWord.resets, BridgeWord.outHead, BridgeWord.inTail, BridgeWord.diskAddr, BridgeWord.usbAddr]
      .map((i) => this.word(i)).concat(Number(this.vtimeNs), Number(this.icount)).join();
  }

  private control(op: number): void {
    Atomics.store(this.words, BridgeWord.ctl, op);
    this.wake();
  }
  pause(): void { this.control(Ctl.pause); }
  resume(): void { this.control(Ctl.resume); }
  quit(): void { this.control(Ctl.quit); }
  /** Pause and write the machine to STATE_FILE; watch saveProgress. */
  save(): void {
    // QEMU writes this word only once the disk has answered all it was asked, and until then it told of an earlier save.
    Atomics.store(this.words, BridgeWord.save, VmBridge.SAVE.indexOf('running'));
    this.control(Ctl.save);
  }
  get saveProgress(): 'idle' | 'running' | 'done' | 'failed' {
    return VmBridge.SAVE[this.word(BridgeWord.save)] ?? 'failed';
  }

  /** On: idle time takes no real time, so boots finish sooner. */
  setTurbo(on: boolean): void {
    Atomics.store(this.words, BridgeWord.turbo, on ? 1 : 0);
    this.wake();
  }

  /** The guest needs a picture of the chamber. Stays true until putPicture(). */
  get pictureWanted(): boolean { return this.word(BridgeWord.camera) === Camera.wanted; }
  /** `jpeg` is a complete 640x480 file. */
  putPicture(jpeg: Uint8Array): void {
    if (jpeg.length > PICTURE_SIZE) throw new Error(`A picture of ${jpeg.length} bytes is too large`);
    new Uint8Array(this.memory, this.word(BridgeWord.cameraAddr), jpeg.length).set(jpeg);
    Atomics.store(this.words, BridgeWord.cameraLen, jpeg.length);
    Atomics.store(this.words, BridgeWord.camera, Camera.ready);
    this.wake();
  }

  /** On: the camera asks for pictures of the page. From the first one on the run cannot be repeated. */
  setLivePictures(on: boolean): void { Atomics.store(this.words, BridgeWord.cameraLive, on ? 1 : 0); }

  /**
   * Pause at the first tick (5 ms of virtual time) from `ns` on, before the
   * next instruction. With `digest` it is the first multiple of 50 ms, and the
   * state there gets one.
   */
  stopAt(ns: bigint, digest: boolean): void {
    Atomics.store(this.words, BridgeWord.digest, digest ? Digest.wanted : Digest.none);
    Atomics.store(this.clocks, Bridge64.stopAtNs, ns);
  }
  /** Send the digest of each part of the machine to onLog as well. */
  logParts(): void { Atomics.store(this.words, BridgeWord.digestLog, 1); }
  /** While the machine has not reached the time of stopAt(). */
  get stopPending(): boolean { return this.clock(Bridge64.stopAtNs) !== 0n; }
  /** Where the last stopAt() stopped, and the SHA-256 of that state in hex. */
  get stopped(): { ns: bigint; digest: string | null } {
    let digest: string | null = null;
    if (this.word(BridgeWord.digest) === Digest.done) {
      digest = String.fromCharCode(...new Uint8Array(this.memory, this.address + DIGEST_TEXT, 64));
    }
    return { ns: this.clock(Bridge64.stoppedNs), digest };
  }

  /** Console output since the last call, or null. */
  readConsole(): Uint8Array | null {
    const head = this.word(BridgeWord.outHead);
    const size = this.word(BridgeWord.outSize);
    let count = (head - this.outTail) >>> 0;
    if (count === 0) return null;
    if (count > size) {
      this.consoleDropped += count - size;
      this.outTail = (head - size) >>> 0;
      count = size;
    }
    const ring = new Uint8Array(this.memory, this.word(BridgeWord.outAddr), size);
    const out = new Uint8Array(count);
    const start = this.outTail % size;
    const first = Math.min(count, size - start);
    out.set(ring.subarray(start, start + first));
    out.set(ring.subarray(0, count - first), first);
    this.outTail = head;
    return out;
  }

  /** Queue console input. Returns the bytes that fitted into the ring. */
  writeConsole(bytes: Uint8Array): number {
    const size = this.word(BridgeWord.inSize);
    const head = this.word(BridgeWord.inHead);
    const free = size - ((head - this.word(BridgeWord.inTail)) >>> 0);
    const count = Math.min(free, bytes.length);
    const ring = new Uint8Array(this.memory, this.word(BridgeWord.inAddr), size);
    for (let i = 0; i < count; i++) ring[((head + i) >>> 0) % size] = bytes[i] ?? 0;
    Atomics.store(this.words, BridgeWord.inHead, (head + count) | 0);
    this.wake();
    return count;
  }
}

/** Virtual seconds per wall-clock second over about the last second. */
export class TimeRatio {
  private readonly samples: { wall: number; virtual: number }[] = [];

  update(vtimeNs: bigint, wallMs: number): number {
    const s = this.samples;
    s.push({ wall: wallMs, virtual: Number(vtimeNs) / 1e6 });
    // Keep one sample older than the window, so that it spans a full second.
    while (s.length > 2 && wallMs - (s[1]?.wall ?? 0) >= 1000) s.shift();
    const first = s[0];
    const last = s[s.length - 1];
    if (!first || !last || last.wall <= first.wall) return 0;
    return (last.virtual - first.virtual) / (last.wall - first.wall);
  }

  reset(): void { this.samples.length = 0; }
}
