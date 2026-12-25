// Loads the QEMU module and starts one machine.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { FatRead } from '../disk/fat32';
import type { UsbImage } from '../disk/usb-stick';
import type { BootFiles } from './boot-files';
import { STATE_FILE, VmBridge } from './bridge';
import type { DiskSource } from './disk-source';
import { clearSticks, hasStick, lockStick } from './disk-store';
import type { DiskWorkerMessage, DiskWorkerRequest, StoreStart } from './disk-worker';
import type { Moment } from '../disk/changes';
import { Patience, type Trouble } from '../fetch-bytes';
import { emulator } from './emulator';
import { until } from './until';

export interface VmOptions {
  /** URL of qemu-system-arm.js; the .wasm is next to it. */
  moduleUrl: string;
  args: readonly string[];
  /** Written to the module's in-memory file system before QEMU starts. */
  files?: readonly { path: string; data: Uint8Array }[];
  disk?: DiskSource;
  /** Where the writes to `disk` go. Without it they end with the machine, unless it is saved. */
  store?: StoreStart;
  /** Result of Vm.saveState() from a machine with the same arguments. */
  resumeFrom?: Uint8Array;
  /** QEMU calls into the page for a file, as it does all the time while it starts. */
  onFileCall?: () => void;
  /** Called before QEMU starts. */
  prepare?: (bridge: VmBridge) => void;
  /** Ends the start: the download of the module, or QEMU while it begins. */
  signal?: AbortSignal;
  onProgress?: (label: string, done: number, total: number) => void;
  /** QEMU's own messages, one line at a time. */
  onLog?: (line: string) => void;
  onExit?: (reason: string) => void;
  onDiskRead?: (bytes: number) => void;
  /** The browser holds this many bytes of changes. Also tells that a full storage has room again. */
  onDiskStored?: (bytes: number) => void;
  /** The disk loaded this many more bytes over the network. */
  onDiskLoaded?: (bytes: number) => void;
  /** What keeps a file from coming, or null. retryDisk() tries it again; until then the start or the machine waits. */
  onTrouble?: (t: Trouble | null) => void;
  /** No room for a write. The machine stands still until retryDisk() succeeds. */
  onDiskFull?: () => void;
}

export interface SavedState {
  data: Uint8Array;
  /** The state of the stored disk that belongs to it, or null if `data` holds the written disk. */
  moment: Moment | null;
}

interface QemuModule {
  wasmMemory: WebAssembly.Memory;
  FS: {
    writeFile(path: string, data: Uint8Array): void;
    readFile(path: string): Uint8Array;
    unlink(path: string): void;
    mkdirTree(path: string): void;
  } & Record<typeof FILE_CALLS[number], (...args: unknown[]) => unknown>;
  _wasm_bridge(): number;
  /** Missing in earlier builds, which links still load. */
  _wasm_bridge_features?(): number;
  _wasm_bridge_stop(): void;
}
/** The system calls of Emscripten's script go through these. */
const FILE_CALLS = ['open', 'close', 'read', 'write', 'llseek', 'stat', 'getStream'] as const;

/** Tells `on` about every file call of QEMU. The threads make them on the main thread. */
function hearFiles(fs: QemuModule['FS'], on: () => void): void {
  for (const name of FILE_CALLS) {
    const real = fs[name];
    // An earlier build, for a link, can lack one.
    if (typeof real !== 'function') continue;
    fs[name] = (...args) => {
      on();
      return real.apply(fs, args);
    };
  }
}

type InstantiateDone = (instance: WebAssembly.Instance, module: WebAssembly.Module) => void;
type Factory = (init: Record<string, unknown>) => Promise<QemuModule>;

/** Why a thread of the emulator died, or null if `line` does not tell that. The words before the reason are those of Emscripten's worker.onerror. */
export function threadError(line: string): string | null {
  if (!line.startsWith('worker sent an error!')) return null;
  const why = line.replace(/^\S+ sent an error! *(?:\S+:\S+: )?(?:Uncaught )?/, '');
  return `one of its threads failed${why === '' || why === 'undefined' ? '' : ` (${why})`}`;
}

/** What the module needs from the browser, or null if all of it is there. */
export function missingFeature(): string | null {
  if (typeof WebAssembly === 'undefined') return 'WebAssembly';
  if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    return 'cross-origin isolation (SharedArrayBuffer)';
  }
  // (func (return_call 0)), and (func try catch_all end)
  const tailCall = [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 18, 0, 11];
  const exceptions = [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 8, 1, 6, 0, 6, 64, 25, 11, 11];
  if (!WebAssembly.validate(new Uint8Array(tailCall))) return 'WebAssembly tail calls';
  if (!WebAssembly.validate(new Uint8Array(exceptions))) return 'WebAssembly exceptions';
  return null;
}

/** The build puts the script into the page, see inlineDiskWorker in vite.config.ts. */
const diskWorker = (): Worker => new Worker(new URL('./disk-worker.ts', import.meta.url), { type: 'module' });

/** Vm.start() has no way to ask for another try. */
const BY_ITSELF_MS = 30_000;
const DISK_STOP_MS = 5000;

/** Settles when the worker no longer reads its source. */
async function stopDisk(disk: Worker): Promise<void> {
  await new Promise<void>((resolve) => {
    // A read can hang in the network.
    const timer = setTimeout(resolve, DISK_STOP_MS);
    const done = () => { clearTimeout(timer); resolve(); };
    disk.addEventListener('message', (ev: MessageEvent<DiskWorkerMessage>) => {
      if (ev.data.type === 'stopped') done();
    });
    disk.addEventListener('error', done);
    tell(disk, { type: 'stop' });
  });
  disk.terminate();
}

const tell = (disk: Worker, m: DiskWorkerRequest) => { disk.postMessage(m); };

type DiskListeners = Pick<VmOptions, 'onDiskRead' | 'onDiskLoaded' | 'onTrouble' | 'onDiskStored' | 'onDiskFull' | 'onLog' | 'onExit'>;

function startDisk(bridge: VmBridge, slot: 'emmc' | 'usb', source: DiskSource, on: DiskListeners, store?: StoreStart): Worker {
  const worker = diskWorker();
  worker.onmessage = (ev: MessageEvent<DiskWorkerMessage>) => {
    if (ev.data.type === 'read') on.onDiskRead?.(ev.data.bytes);
    else if (ev.data.type === 'loaded') on.onDiskLoaded?.(ev.data.bytes);
    else if (ev.data.type === 'trouble') on.onTrouble?.(ev.data.trouble);
    else if (ev.data.type === 'stored') on.onDiskStored?.(ev.data.bytes);
    else if (ev.data.type === 'full') on.onDiskFull?.();
    else if (ev.data.type === 'gone') on.onExit?.(ev.data.message);
    else if (ev.data.type === 'error') on.onLog?.(`disk: ${ev.data.message}`);
    else if (ev.data.type === 'failed') on.onExit?.(`the disk cannot be opened: ${ev.data.message}`);
  };
  worker.onerror = (ev) => on.onExit?.(`the disk worker failed: ${ev.message}`);
  tell(worker, { type: 'start', memory: bridge.memory, bridge: bridge.address, slot, source, ...(store && { store }) });
  return worker;
}

/** For what is loaded before there is a machine. */
export interface StartListeners {
  signal?: AbortSignal;
  onDiskLoaded?: (bytes: number) => void;
  /** `again` tries once more what has failed. */
  onTrouble?: (t: Trouble | null, again: () => void) => void;
}

/** What a machine with this stored disk starts with: its own kernel and firmware, which an update may have replaced. */
export async function readStoredBoot(source: DiskSource, store: StoreStart, on: StartListeners = {}): Promise<BootFiles> {
  const worker = diskWorker();
  const { signal } = on;
  const stopped = new Promise<never>((_, reject) => {
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  stopped.catch(() => {});
  worker.addEventListener('message', (ev: MessageEvent<DiskWorkerMessage>) => {
    if (ev.data.type === 'loaded') on.onDiskLoaded?.(ev.data.bytes);
    else if (ev.data.type === 'trouble') on.onTrouble?.(ev.data.trouble, () => tell(worker, { type: 'retry' }));
  });
  try {
    return await Promise.race([stopped, askBoot(worker, { type: 'boot', disk: { source, store } })]);
  } finally {
    worker.terminate();
    on.onTrouble?.(null, () => {});
  }
}

async function askPart(worker: Worker, offset: number, length: number, stick?: { source: DiskSource; store: StoreStart }): Promise<Uint8Array> {
  const { data, error } = await ask(worker, { type: 'read', offset, length, ...(stick && { stick }) }, 'part', ANSWER_MS);
  if (!data) throw new Error(error ?? 'The USB stick cannot be read');
  return data;
}

/** `used` gets a reader of a stick that was in the port when its page or machine ended. False if there is none, or another tab uses it. */
export async function readLeftStick({ blob, size }: UsbImage, id: string, used: (read: FatRead) => Promise<void>): Promise<boolean> {
  if (!await hasStick(id)) return false;
  const free = await lockStick(id).catch(() => null);
  if (!free) return false;
  const worker = new Worker(new URL('./disk-worker.ts', import.meta.url), { type: 'module' });
  try {
    await used((offset, length) => askPart(worker, offset, length, { source: { kind: 'blob', blob }, store: { id, size, kept: null } }));
    return true;
  } finally {
    await stopDisk(worker);
    free();
    void clearSticks();
  }
}

async function askBoot(worker: Worker, request: DiskWorkerRequest): Promise<BootFiles> {
  const { files, error } = await ask(worker, request, 'boot', ANSWER_MS);
  if (!files) throw new Error(error ?? 'The disk of the printer cannot be read');
  return files;
}

/** Without a word from the worker. */
const ANSWER_MS = 60_000;

/**
 * Sends `request` and waits for `answer`. While the worker has a trouble with
 * a download the limit does not count: the download has its own, says nothing
 * more until it ends, and may then wait for the visitor.
 */
export function ask<T extends DiskWorkerMessage['type']>(
  worker: Worker, request: DiskWorkerRequest, answer: T, limitMs: number,
): Promise<Extract<DiskWorkerMessage, { type: T }>> {
  return new Promise((resolve, reject) => {
    const settle = (end: () => void) => {
      clearTimeout(timer);
      worker.removeEventListener('message', hear);
      worker.removeEventListener('error', broken);
      end();
    };
    const hear = (ev: MessageEvent<DiskWorkerMessage>) => {
      const m = ev.data;
      clearTimeout(timer);
      if (m.type !== 'trouble' || !m.trouble) timer = later();
      if (m.type === answer) settle(() => resolve(m as Extract<DiskWorkerMessage, { type: T }>));
    };
    const broken = (ev: ErrorEvent) => settle(() => reject(new Error(`the disk worker failed: ${ev.message}`)));
    const later = () => setTimeout(() => settle(() => reject(new Error('The disk did not answer'))), limitMs);
    let timer = later();
    worker.addEventListener('message', hear);
    worker.addEventListener('error', broken);
    tell(worker, request);
  });
}

/** A stick is in the port, which a saved machine cannot hold. */
export class StickIn extends Error {
  constructor() {
    super('Take the USB stick out before you save the printer');
  }
}

export class Vm {
  readonly bridge: VmBridge;
  private readonly module: QemuModule;
  private readonly disk: Worker | null;
  private readonly listeners: DiskListeners;
  private usb: Worker | null = null;
  /** When the printer last read something new from the stick, as performance.now(). */
  usbReadAt = -Infinity;

  private constructor(module: QemuModule, bridge: VmBridge, disk: Worker | null, listeners: DiskListeners) {
    this.listeners = listeners;
    this.module = module;
    this.bridge = bridge;
    this.disk = disk;
  }

  static async start(o: VmOptions): Promise<Vm> {
    const missing = missingFeature();
    if (missing) throw new Error(`This browser does not provide ${missing}`);
    // The page has loaded them before; other callers wait here.
    const { script: js, module: wasm } = await emulator(o.moduleUrl, new Patience((t) => o.onTrouble?.(t), o.signal, BY_ITSELF_MS),
      (done, total) => o.onProgress?.('Loading the emulator', done, total));
    const base = new URL('.', new URL(o.moduleUrl, location.href)).href;
    const { default: create } = await import(/* @vite-ignore */ js) as { default: Factory };
    let disk: Worker | null = null;
    let bridge: VmBridge | null = null;
    let begun: QemuModule | null = null;
    let cancel = () => {};
    // The factory's promise never settles if instantiation fails.
    const module = await new Promise<QemuModule>((resolve, reject) => {
      cancel = () => {
        // Its threads would keep the memory, and the disk its worker.
        begun?._wasm_bridge_stop();
        reject(o.signal?.reason);
      };
      o.signal?.addEventListener('abort', cancel);
      create({
        arguments: [...o.args, ...(o.resumeFrom ? ['-incoming', `file:${STATE_FILE}`] : [])],
        mainScriptUrlOrBlob: js,
        locateFile: (f: string) => base + f,
        instantiateWasm(imports: WebAssembly.Imports, done: InstantiateDone) {
          WebAssembly.instantiate(wasm, imports).then((i) => done(i, wasm), reject);
          return {};
        },
        print: (line: string) => o.onLog?.(line),
        printErr: (line: string) => {
          o.onLog?.(line);
          // Emscripten's words for an exception in a thread, such as a TB the
          // browser has no memory to compile. The machine stands still then.
          const why = threadError(line);
          if (why !== null) o.onExit?.(why);
        },
        onAbort: (what: unknown) => {
          reject(new Error(`QEMU aborted: ${String(what)}`));
          o.onExit?.(`it aborted (${String(what)})`);
        },
        onExit: (code: number) => o.onExit?.(`exit code ${code}`),
        preRun: [(m: QemuModule) => {
          begun = m;
          for (const f of o.files ?? []) {
            m.FS.mkdirTree(f.path.slice(0, f.path.lastIndexOf('/')) || '/');
            m.FS.writeFile(f.path, f.data);
          }
          if (o.resumeFrom) m.FS.writeFile(STATE_FILE, o.resumeFrom);
          if (o.onFileCall) hearFiles(m.FS, o.onFileCall);
          // Before main(): opening the machine can already read the disk.
          const memory = m.wasmMemory.buffer;
          bridge = new VmBridge(memory, m._wasm_bridge(), m._wasm_bridge_features?.() ?? 0);
          o.prepare?.(bridge);
          if (o.disk) {
            if (o.store) bridge.setDiskStores();
            disk = startDisk(bridge, 'emmc', o.disk, o, o.store);
          }
        }],
      }).then(resolve, reject);
    }).catch(async (e: unknown) => {
      if (disk) await stopDisk(disk);
      throw e;
    }).finally(() => o.signal?.removeEventListener('abort', cancel));
    if (!bridge) throw new Error('QEMU started without its bridge');
    const vm = new Vm(module, bridge, disk, o);
    // A machine is saved in the paused state. QEMU obeys once it is loaded.
    if (o.resumeFrom) vm.bridge.resume();
    return vm;
  }

  /** Address of the twin region, or 0 while the machine has none. */
  twinAddress(): number {
    // The call refreshes the field; the region is static in this build.
    this.module._wasm_bridge();
    return this.bridge.twinAddress;
  }

  /**
   * Supply the image that the twin command for AD5M_IN_USB_STICK plugs in.
   * Without a store, what the guest writes to it is lost when it is unplugged.
   */
  setUsbImage({ blob, size }: UsbImage, store?: StoreStart): void {
    if (this.usb) throw new Error('A USB image is set already');
    if (size === 0 || size % 512 !== 0 || size < blob.size) throw new Error('The USB image is not a multiple of 512 bytes');
    this.bridge.setUsbStores(store !== undefined);
    this.bridge.setUsbSize(size);
    this.usbReadAt = -Infinity;
    // Its bytes do not count as those of the printer's disk.
    this.usb = startDisk(this.bridge, 'usb', { kind: 'blob', blob }, {
      onDiskRead: () => { this.usbReadAt = performance.now(); },
      onLog: (line) => this.listeners.onLog?.(`USB ${line}`),
      onExit: (why) => this.listeners.onLog?.(`USB stick: ${why}`),
    }, store);
  }

  /** The stick as the printer left it: between usbOpen getting false and clearUsbImage. Only with a store. */
  async readUsb(offset: number, length: number): Promise<Uint8Array> {
    if (!this.usb || this.bridge.usbOpen) throw new Error('The USB stick cannot be read now');
    return askPart(this.usb, offset, length);
  }

  /** After the unplug command, once its input bit has cleared. */
  async clearUsbImage(): Promise<void> {
    // QEMU would wait for the worker forever.
    if (this.bridge.usbOpen) throw new Error('The USB stick is still plugged in');
    this.bridge.setUsbSize(0);
    const usb = this.usb;
    this.usb = null;
    if (usb) await stopDisk(usb);
  }

  /** After onDiskFull. */
  retryDisk(): void { if (this.disk) tell(this.disk, { type: 'retry' }); }

  /** The moment of the saved machine that is kept from now on, or null. */
  releaseDisk(kept: Moment | null): void { if (this.disk) tell(this.disk, { type: 'release', kept }); }

  /** What a machine would start with from the stored disk as it is now. */
  readBoot(): Promise<BootFiles> {
    if (!this.disk) return Promise.reject(new Error('The printer has no disk'));
    return askBoot(this.disk, { type: 'boot' });
  }

  /** Settles with the present state of the stored disk, which is kept then, or with null if nothing is stored. */
  private async pinDisk(limitMs: number): Promise<Moment | null> {
    if (!this.disk) return null;
    const { moment, error } = await ask(this.disk, { type: 'pin' }, 'pinned', limitMs);
    if (error !== undefined) throw new Error(error);
    return moment;
  }

  /**
   * Pause and return the whole machine: RAM and devices, and what was written to the disk unless that is stored.
   * It stays paused; resume it with bridge.resume().
   */
  async saveState(limitMs = 60_000): Promise<SavedState> {
    const { bridge, module } = this;
    if (bridge.usbOpen) throw new StickIn();
    bridge.save();
    if (!await until(() => bridge.saveProgress !== 'running', limitMs, 150)) throw new Error('It took too long');
    if (bridge.saveProgress !== 'done') throw new Error('QEMU could not write its state');
    const data = module.FS.readFile(STATE_FILE);
    module.FS.unlink(STATE_FILE);
    return { data, moment: await this.pinDisk(limitMs) };
  }

  /** Settles when nothing reads the disk source any more. */
  async dispose(): Promise<void> {
    this.module._wasm_bridge_stop();
    await Promise.all([this.disk, this.usb].map((w) => w && stopDisk(w)));
  }
}
