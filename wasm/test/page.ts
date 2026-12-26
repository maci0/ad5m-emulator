// Test page: runs the machine described by /config behind WasmBackend and
// reports to wasm/test/run.ts every 250 ms.
// SPDX-License-Identifier: GPL-2.0-or-later
import { WasmBackend } from '../../web/src/twin/wasm-backend';
import { AD5M_DEP_RECORD_SIZE, AD5M_DEP_RING_LEN, Ad5mTwinStateLayout } from '../../web/src/twin/layout.gen';
import { TwinReader } from '../../web/src/twin/reader';
import { loadState, stateKey, storeState } from '../../web/src/vm/state-store';
import { buildUsbStick } from '../../web/src/disk/usb-stick';
import { sha256Hex } from '../../web/src/fetch-bytes';
import { ad5mMachine } from '../../web/src/vm/ad5m';
import { storedMachine } from '../../web/src/vm/stored-machine';
import { VmBridge } from '../../web/src/vm/bridge';
import { lockStick, resetDisk } from '../../web/src/vm/disk-store';
import type { StoreStart } from '../../web/src/vm/disk-worker';
import { Vm } from '../../web/src/vm/machine';
import type { Report, TestConfig, WireInput } from './run';

const config = await (await fetch('/config')).json() as TestConfig;
const t0 = performance.now();
let consoleText = '';
let log = '';
let diskBytes = 0;
let diskStored = 0;
let full = false;
const digests: string[] = [];
let digestMs = 0;
const events = { deposition: 0, uart: 0, mmio: 0 };
const decoder = new TextDecoder();

if (location.search.startsWith('?export')) {
  // What a tab that ended left behind.
  const id = config.stored ?? '';
  const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks')).getDirectoryHandle(id);
  for (const name of ['data', 'index']) {
    await fetch(`/export/${name}`, { method: 'POST', body: await (await dir.getFileHandle(name)).getFile() });
  }
  location.search = location.search === '?export-fresh' ? '' : '?resume';
  await new Promise(() => {});
}

/** The deposition records as QEMU wrote them. The backend leaves out their times. */
const deposits: Uint8Array<ArrayBuffer>[] = [];
if (config.deposits) {
  const drain = TwinReader.prototype.drainDeposition;
  let tail = 0;
  TwinReader.prototype.drainDeposition = function () {
    const head = this.view.getUint32(this.header.offState + Ad5mTwinStateLayout.dep_head, true);
    for (; tail !== head; tail = (tail + 1) >>> 0) {
      const at = this.header.offDepRing + (tail % AD5M_DEP_RING_LEN) * AD5M_DEP_RECORD_SIZE;
      deposits.push(new Uint8Array(this.bytes.subarray(at, at + AD5M_DEP_RECORD_SIZE)));
    }
    return drain.call(this);
  };
}

/** A stick whose writes are stored. In the session storage while it is in, for a page that resumes the machine. */
interface KeptStick { name: string; size: number; bytes: number }
const STICK = 'stick';
/** The image holds the time it was made. */
const STICK_MADE = new Date(2026, 0, 1);
const stickImage = ({ name, size, bytes }: KeptStick) => buildUsbStick(
  [{ name, data: new Blob([new Uint8Array(size).map((_, i) => (i * 31) >> 8)]) }], STICK_MADE, { bytes });
/** Two runs can be compared only with the same bytes on the stick. */
const logStick = async (blob: Blob) => { log += `[stick] ${await sha256Hex(new Uint8Array(await blob.arrayBuffer()))}\n`; };
const stickStore = (size: number): StoreStart => ({ id: STICK, size, kept: null });
let kept: KeptStick | null = null;
/** While the page holds this lock, an unplug leaves the writes of the stick for sendStick. */
let freeStick = () => {};
const LOCK_MS = 5000;
/** A lock that was just given back can still count as taken for a moment, in Firefox. */
async function holdStick(): Promise<void> {
  for (const end = performance.now() + LOCK_MS; ;) {
    try {
      freeStick = await lockStick(STICK);
      return;
    } catch (e) {
      if (performance.now() > end) throw e;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}
const stickWrites = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-stick-writes', { create: true });
const setUsbImage = Vm.prototype.setUsbImage;
Vm.prototype.setUsbImage = function (image) { setUsbImage.call(this, image, kept ? stickStore(image.size) : undefined); };

/** Serves the stick that was in when the machine was saved. */
let stickWorker: Worker | null = null;
const wasIn = location.search === '?resume' ? sessionStorage.getItem(STICK) : null;
sessionStorage.removeItem(STICK);
if (wasIn !== null) {
  kept = JSON.parse(wasIn) as KeptStick;
  await holdStick();
  const { blob, size } = stickImage(kept);
  const start = Vm.start.bind(Vm);
  Vm.start = (o) => start({ ...o, prepare: (b) => {
    o.prepare?.(b);
    b.setUsbStores(true);
    b.setUsbSize(size);
    stickWorker = new Worker('/web/src/vm/disk-worker.ts', { type: 'module' });
    stickWorker.postMessage({ type: 'start', memory: b.memory, bridge: b.address, slot: 'usb', source: { kind: 'blob', blob }, store: stickStore(size) });
  } });
}
async function sendStick(stick: KeptStick): Promise<void> {
  if (stickWorker) {
    const w = stickWorker;
    await new Promise((r) => { w.onmessage = (ev: MessageEvent<{ type: string }>) => { if (ev.data.type === 'stopped') r(null); }; w.postMessage({ type: 'stop' }); });
    w.terminate();
    stickWorker = null;
  }
  const dir = await (await stickWrites()).getDirectoryHandle(STICK);
  await fetch('/export/stick', { method: 'POST', body: stickImage(stick).blob });
  for (const name of ['data', 'index']) {
    await fetch(`/export/${name}`, { method: 'POST', body: await (await dir.getFileHandle(name)).getFile() });
  }
}

const files = await Promise.all(config.files.map(async (path) =>
  ({ path, data: new Uint8Array(await (await fetch(`/file${path}`)).arrayBuffer()) })));
const key = await stateKey(config.moduleUrl, config.args);
const piped = (s: ReadableStream, how: CompressionStream | DecompressionStream) =>
  new Response(s.pipeThrough(how)).arrayBuffer();
const found = location.search && !config.stored ? (await loadState(key))?.state ?? null
  : config.resume ? new Uint8Array(await piped((await fetch('/state')).body!, new DecompressionStream('gzip'))) : null;
const saved = location.search === '?broken' ? found?.slice(0, found.length / 2) ?? null : found;

if (location.search && !saved && !config.stored) log += '[page] no saved state\n';
let stored = 0;
const source = { kind: 'url' as const, url: '/disk', size: config.disk };
const clock = Date.now;
// storedMachine() starts a new printer at the time of the computer.
if (config.startTime !== null) { const at = config.startTime; Date.now = () => at; }
const lasting = config.stored && config.printer ? await storedMachine({
  ...config.printer, moduleUrl: config.moduleUrl, disk: source, id: config.stored, version: 'test',
  extraArgs: config.args, restore: location.search === '?resume', ...(files[0] ? { eboardBoot: files[0].data } : {}),
}) : null;
Date.now = clock;
const machine = lasting ? lasting.options : config.printer
  ? await ad5mMachine({
    ...config.printer, disk: source, startTime: new Date(config.startTime ?? Date.now()), extraArgs: config.args,
    ...(files[0] ? { eboardBoot: files[0].data } : {}),
  })
  : { args: config.args, files, ...(config.disk ? { disk: source } : {}) };
log += `QEMU arguments: ${machine.args.join(' ')}\n`;
if (config.replay && config.plugged !== null) {
  // QEMU opens the image when the input of the recording plugs the stick in.
  const stick = buildUsbStick([{ name: config.plugged, data: await (await fetch('/stick')).blob() }], STICK_MADE);
  await logStick(stick.blob);
  const start = Vm.start.bind(Vm);
  await resetDisk(STICK);
  Vm.start = async (o) => { const vm = await start(o); vm.setUsbImage(stick, stickStore(stick.size)); return vm; };
}
let pictures = 0;
async function chamberPicture(): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(640, 480);
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#246';
  g.fillRect(0, 0, 640, 480);
  g.fillStyle = '#fff';
  g.font = '200px sans-serif';
  g.fillText(String(pictures++), 100, 300);
  const jpeg = await canvas.convertToBlob({ type: 'image/jpeg' });
  await fetch('/picture', { method: 'POST', body: jpeg });
  return new Uint8Array(await jpeg.arrayBuffer());
}
const backend = new WasmBackend({
  moduleUrl: config.moduleUrl,
  ...machine,
  ...(saved ? { resumeFrom: saved } : {}),
  onLog: (line) => { log += `${line}\n`; },
  onDiskRead: (n) => { diskBytes += n; },
  onDiskStored: (n) => { diskStored = n; full = false; },
  onDiskFull: () => { full = true; },
  chamberPicture, logParts: config.parts,
  ...(config.replay ? {
    replay: {
      until: BigInt(config.replay.until), checks: config.replay.checks.map(BigInt),
      inputs: config.replay.inputs.map(([at, op, ...words]) => ({ at: BigInt(at), op, words })),
      onCheck: (d) => { digests.push(`${d.at} ${d.digest}`); },
    },
  } : {}),
});
if (config.replay) void backend.replayed().then((d) => { digests.push(`${d.at} ${d.digest}`); }, (e: unknown) => { log += `[page] ${String(e)}\n`; });
const echoes: number[] = [];
let pinged = 0;
backend.onConsole((b) => {
  if (pinged) echoes.push(performance.now() - pinged);
  pinged = 0;
  consoleText += decoder.decode(b, { stream: true }); });
backend.onDeposition((b) => { events.deposition += b.count; });
backend.onUart((e) => { events.uart += e.length; });
backend.onMmio((e) => { events.mmio += e.length; });
backend.onStatus((s) => { if (s.phase !== 'loading') log += `[status] ${JSON.stringify(s)}\n`; });

let stopped = false;
let usb = '';
let stillMs = 0;
let vtime = -1;
let vtimeAt = performance.now();
setInterval(() => {
  const now = performance.now();
  const v = backend.clocks()?.vtimeS ?? -1;
  stillMs = Math.max(stillMs, now - vtimeAt);
  if (v !== vtime) vtimeAt = now;
  vtime = v;
}, 5);

let lastFb = -1;
let busy = false;
async function report(): Promise<void> {
  if (busy) return;
  busy = true;
  const s = backend.snapshot();
  const body: Report = {
    t: performance.now() - t0, args: machine.args, console: consoleText, log, diskBytes, events,
    dropped: backend.dropped.deposition,
    phase: backend.status().phase, clocks: backend.clocks(),
    snapshot: s && {
      stage: s.bootStage, vtime: Number(s.vtimeNs) / 1e9, ratio: s.timeRatio, fbSeq: s.fbSeq,
      hotend: s.temp.hotend, inputs: s.inputs, light: s.ledChamber, filament: s.filamentMm, z: s.pos[2],
    },
    regions: backend.mmioRegions().length, stored, resumed: saved !== null || lasting?.restored === true, diskStored, full,
    echoes, stillMs, stopped, usb, digests, digestMs, forgeX: lasting?.forgeX ?? null,
    inputs: backend.inputs().map((i) => [String(i.at), i.op, ...i.words] as WireInput),
  };
  stillMs = 0;
  consoleText = '';
  log = '';
  const reply = await (await fetch('/report', { method: 'POST', body: JSON.stringify(body) })).json() as {
    do?: string; text?: string; x?: number; y?: number; down?: boolean; on?: boolean; name?: string; size?: number; keep?: boolean; broken?: boolean; after?: number; fresh?: boolean; bytes?: number; stick?: boolean;
  };
  if (reply.do === 'digest') {
    const from = performance.now();
    const d = await backend.digest();
    digestMs = performance.now() - from;
    digests.push(`${d.at} ${d.digest}`);
  }
  if (reply.do === 'pause') backend.pause();
  if (reply.do === 'resume') backend.resume();
  if (reply.do === 'turbo') backend.setTurbo(reply.on ?? false);
  if (reply.do === 'save') {
    const usbOpen = Object.getOwnPropertyDescriptor(VmBridge.prototype, 'usbOpen')!;
    if (reply.stick) Object.defineProperty(VmBridge.prototype, 'usbOpen', { configurable: true, get: () => false });
    try {
      const state = await backend.saveState();
      if (reply.stick) sessionStorage.setItem(STICK, JSON.stringify(kept));
      log += `[page] state of ${state.data.length} bytes\n`;
      if (reply.keep) {
        const body = await piped(new Blob([state.data as Uint8Array<ArrayBuffer>]).stream(), new CompressionStream('gzip'));
        await fetch('/state', { method: 'POST', body });
      }
      stored = lasting ? await lasting.keep(state, { version: null, at: Date.now(), own: 0, build: '', recipe: null }, backend.history(), backend.finger, (m) => backend.releaseDisk(m)) : await storeState(key, state.data, { startTime: config.startTime ?? 0, disk: null, history: backend.history() });
    } catch (e) {
      log += `[page] ${String(e)}\n`;
      stored = -1;
    }
    Object.defineProperty(VmBridge.prototype, 'usbOpen', usbOpen);
  }
  if (reply.do === 'ping') {
    pinged = performance.now();
    backend.consoleInput(new Uint8Array([10]));
  }
  if (reply.do === 'plug' && reply.bytes !== undefined) {
    const stick: KeptStick = { name: reply.name ?? '', size: reply.size ?? 0, bytes: reply.bytes };
    if (reply.keep) {
      await holdStick();
      await (await stickWrites()).removeEntry(STICK, { recursive: true }).catch((e: unknown) => {
        if (!(e instanceof DOMException && e.name === 'NotFoundError')) throw e;
      });
    }
    kept = reply.keep ? stick : null;
    usb = await backend.plugUsb(stickImage(stick)).then(() => 'plugged', String);
  } else if (reply.do === 'plug') {
    const data = reply.size === undefined ? await (await fetch('/stick')).blob()
      : new Blob([new Uint8Array(reply.size).map((_, i) => (i * 31) >> 8)]);
    const repeatable = config.stored !== null && config.startTime !== null;
    const stick = buildUsbStick([{ name: reply.name ?? '', data }], repeatable ? STICK_MADE : undefined);
    if (repeatable) await logStick(stick.blob);
    usb = await backend.plugUsb(stick.blob).then(() => 'plugged', String);
  }
  if (reply.do === 'unplug') {
    usb = await backend.unplugUsb().then(async () => {
      if (kept) await sendStick(kept);
      kept = null;
      freeStick();
      return 'unplugged';
    }).catch(String);
  }
  if (reply.do === 'stop') {
    await backend.dispose();
    stopped = true;
  }
  if (reply.do === 'deposits') await fetch('/export/deposits', { method: 'POST', body: new Blob(deposits) });
  if (reply.do === 'profraw') {
    // The runtime of LLVM writes it to the module's file system, as default_SIGNATURE_0.profraw.
    const { module } = (backend as unknown as { vm: { module: { ___llvm_profile_write_file(): number; FS: { readdir(path: string): string[]; readFile(path: string): Uint8Array } } } }).vm;
    try {
      const failed = module.___llvm_profile_write_file();
      if (failed) throw new Error(`status ${failed}`);
      const file = module.FS.readdir('/').find((f) => f.endsWith('.profraw'));
      await fetch('/export/profraw', { method: 'POST', body: new Uint8Array(module.FS.readFile(`/${file}`)) });
    } catch (e) {
      log += `[page] no profile: ${e instanceof Error ? String(e) : JSON.stringify(e)}\n`;
    }
  }
  if (reply.do === 'restart') backend.send({ op: 'reset' });
  if (reply.do === 'retry') backend.retryDisk();
  if (reply.do === 'export') {
    // Like a tab that is closed: nothing is told to end.
    setTimeout(() => { location.search = reply.fresh ? '?export-fresh' : '?export'; }, reply.after ?? 0);
  }
  if (reply.do === 'reload') location.search = reply.broken ? '?broken' : '?resume';
  if (reply.do === 'type') backend.consoleInput(new TextEncoder().encode(reply.text ?? ''));
  if (reply.do === 'touch') backend.send({ op: 'touch', x: reply.x ?? 0, y: reply.y ?? 0, down: reply.down ?? false });
  if (reply.do === 'shot' && s && s.fbSeq !== lastFb) {
    lastFb = s.fbSeq;
    const fb = backend.framebuffer();
    if (fb) await fetch('/shot', { method: 'POST', body: fb.slice().buffer });
  }
  busy = false;
}
setInterval(() => { void report(); }, 250);
await backend.start();
if (config.turbo) backend.setTurbo(true);
