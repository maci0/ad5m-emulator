// Loads the QEMU module and starts one machine.
// SPDX-License-Identifier: GPL-2.0-or-later

import { STATE_FILE, VmBridge } from './bridge';
import type { DiskSource } from './disk-source';
import type { DISK_STOP, DiskWorkerMessage, DiskWorkerStart } from './disk-worker';

export interface VmOptions {
  /** URL of qemu-system-arm.js; the .wasm is next to it. */
  moduleUrl: string;
  args: readonly string[];
  /** Written to the module's in-memory file system before QEMU starts. */
  files?: readonly { path: string; data: Uint8Array }[];
  disk?: DiskSource;
  /** Result of Vm.saveState() from a machine with the same arguments. */
  resumeFrom?: Uint8Array;
  /** Ends the download of the module. */
  signal?: AbortSignal;
  onProgress?: (label: string, done: number, total: number) => void;
  /** QEMU's own messages, one line at a time. */
  onLog?: (line: string) => void;
  onExit?: (reason: string) => void;
  onDiskRead?: (bytes: number) => void;
}

interface QemuModule {
  wasmMemory: WebAssembly.Memory;
  FS: {
    writeFile(path: string, data: Uint8Array): void;
    readFile(path: string): Uint8Array;
    unlink(path: string): void;
    mkdirTree(path: string): void;
  };
  _wasm_bridge(): number;
  PThread?: { terminateAllThreads(): void };
}
type InstantiateDone = (instance: WebAssembly.Instance, module: WebAssembly.Module) => void;
type Factory = (init: Record<string, unknown>) => Promise<QemuModule>;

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

/** Compile while downloading, reporting the bytes received. */
async function compile(
  url: string, onProgress: (done: number, total: number) => void, signal?: AbortSignal,
): Promise<WebAssembly.Module> {
  const res = await fetch(url, signal ? { signal } : {});
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} loading ${url}`);
  // With a content encoding the length is that of the compressed body.
  const total = res.headers.has('Content-Encoding') ? 0 : Number(res.headers.get('Content-Length') ?? 0);
  let done = 0;
  const counted = res.body.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      done += chunk.length;
      onProgress(done, Math.max(total, done));
      controller.enqueue(chunk);
    },
  }));
  return WebAssembly.compileStreaming(
    new Response(counted, { headers: { 'Content-Type': 'application/wasm' } }));
}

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
    disk.postMessage('stop' satisfies typeof DISK_STOP);
  });
  disk.terminate();
}

type DiskListeners = Pick<VmOptions, 'onDiskRead' | 'onLog' | 'onExit'>;

function startDisk(bridge: VmBridge, slot: 'emmc' | 'usb', source: DiskSource, on: DiskListeners): Worker {
  const worker = new Worker(new URL('./disk-worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent<DiskWorkerMessage>) => {
    if (ev.data.type === 'read') on.onDiskRead?.(ev.data.bytes);
    else if (ev.data.type === 'error') on.onLog?.(`disk: ${ev.data.message}`);
    else if (ev.data.type === 'failed') on.onExit?.(`the disk cannot be opened: ${ev.data.message}`);
  };
  worker.onerror = (ev) => on.onExit?.(`the disk worker failed: ${ev.message}`);
  worker.postMessage({ memory: bridge.memory, bridge: bridge.address, slot, source } satisfies DiskWorkerStart);
  return worker;
}

export class Vm {
  readonly bridge: VmBridge;
  private readonly module: QemuModule;
  private readonly disk: Worker | null;
  private readonly listeners: DiskListeners;
  private usb: Worker | null = null;

  private constructor(module: QemuModule, bridge: VmBridge, disk: Worker | null, listeners: DiskListeners) {
    this.listeners = listeners;
    this.module = module;
    this.bridge = bridge;
    this.disk = disk;
  }

  static async start(o: VmOptions): Promise<Vm> {
    const missing = missingFeature();
    if (missing) throw new Error(`This browser does not provide ${missing}`);
    const js = new URL(o.moduleUrl, location.href).href;
    const base = js.slice(0, js.lastIndexOf('/') + 1);
    const wasm = await compile(`${base}qemu-system-arm.wasm`,
      (done, total) => o.onProgress?.('Loading QEMU', done, total), o.signal);
    const { default: create } = await import(/* @vite-ignore */ js) as { default: Factory };
    let disk: Worker | null = null;
    let bridge: VmBridge | null = null;
    // The factory's promise never settles if instantiation fails.
    const module = await new Promise<QemuModule>((resolve, reject) => {
      create({
        arguments: [...o.args, ...(o.resumeFrom ? ['-incoming', `file:${STATE_FILE}`] : [])],
        mainScriptUrlOrBlob: js,
        locateFile: (f: string) => base + f,
        instantiateWasm(imports: WebAssembly.Imports, done: InstantiateDone) {
          WebAssembly.instantiate(wasm, imports).then((i) => done(i, wasm), reject);
          return {};
        },
        print: (line: string) => o.onLog?.(line),
        printErr: (line: string) => o.onLog?.(line),
        onAbort: (what: unknown) => {
          reject(new Error(`QEMU aborted: ${String(what)}`));
          o.onExit?.(`aborted: ${String(what)}`);
        },
        onExit: (code: number) => o.onExit?.(`exit code ${code}`),
        preRun: [(m: QemuModule) => {
          for (const f of o.files ?? []) {
            m.FS.mkdirTree(f.path.slice(0, f.path.lastIndexOf('/')) || '/');
            m.FS.writeFile(f.path, f.data);
          }
          if (o.resumeFrom) m.FS.writeFile(STATE_FILE, o.resumeFrom);
          // Before main(): opening the machine can already read the disk.
          const memory = m.wasmMemory.buffer;
          bridge = new VmBridge(memory, m._wasm_bridge());
          if (o.disk) {
            disk = startDisk(bridge, 'emmc', o.disk, o);
          }
        }],
      }).then(resolve, reject);
    }).catch(async (e: unknown) => {
      if (disk) await stopDisk(disk);
      throw e;
    });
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
   * What the guest writes to it is lost when it is unplugged.
   */
  setUsbImage(blob: Blob): void {
    if (this.usb) throw new Error('A USB image is set already');
    if (blob.size === 0 || blob.size % 512 !== 0) throw new Error('The USB image is not a multiple of 512 bytes');
    this.bridge.setUsbSize(blob.size);
    this.usb = startDisk(this.bridge, 'usb', { kind: 'blob', blob }, this.listeners);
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

  /**
   * Pause and return the whole machine: RAM, devices and written disk chunks.
   * It stays paused; resume it with bridge.resume().
   */
  async saveState(limitMs = 60_000): Promise<Uint8Array> {
    const { bridge, module } = this;
    if (bridge.usbOpen) throw new Error('Unplug the USB stick before saving the machine');
    const end = performance.now() + limitMs;
    bridge.save();
    // The first look can still see the outcome of an earlier call.
    do {
      await new Promise((r) => setTimeout(r, 150));
      if (performance.now() > end) throw new Error('Saving the machine took too long');
    } while (bridge.saveProgress === 'running');
    if (bridge.saveProgress !== 'done') throw new Error('QEMU could not save the machine');
    const data = module.FS.readFile(STATE_FILE);
    module.FS.unlink(STATE_FILE);
    return data;
  }

  /** Settles when nothing reads the disk source any more. */
  async dispose(): Promise<void> {
    this.module.PThread?.terminateAllThreads();
    await Promise.all([this.disk, this.usb].map((w) => w && stopDisk(w)));
  }
}
