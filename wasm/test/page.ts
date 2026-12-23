// Test page: runs the machine described by /config behind WasmBackend and
// reports to wasm/test/run.ts every 250 ms.
// SPDX-License-Identifier: GPL-2.0-or-later
import { WasmBackend } from '../../web/src/twin/wasm-backend';
import { AD5M_DEP_RECORD_SIZE, AD5M_DEP_RING_LEN, Ad5mTwinStateLayout } from '../../web/src/twin/layout.gen';
import { TwinReader } from '../../web/src/twin/reader';
import { loadState, stateKey, storeState } from '../../web/src/vm/state-store';
import { buildUsbStick } from '../../web/src/disk/usb-stick';
import { ad5mMachine } from '../../web/src/vm/ad5m';
import { storedMachine } from '../../web/src/vm/stored-machine';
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

const files = await Promise.all(config.files.map(async (path) =>
  ({ path, data: new Uint8Array(await (await fetch(`/file${path}`)).arrayBuffer()) })));
const key = await stateKey(config.moduleUrl, config.args);
const piped = (s: ReadableStream, how: CompressionStream | DecompressionStream) =>
  new Response(s.pipeThrough(how)).arrayBuffer();
const found = config.resume
  ? new Uint8Array(await piped((await fetch('/state')).body!, new DecompressionStream('gzip')))
  : location.search && !config.stored ? (await loadState(key))?.state ?? null : null;
const saved = location.search === '?broken' ? found?.slice(0, found.length / 2) ?? null : found;

if (location.search && !saved && !config.stored) log += '[page] no saved state\n';
let stored = 0;
const source = { kind: 'url' as const, url: '/disk', size: config.disk };
const lasting = config.stored && config.printer ? await storedMachine({
  moduleUrl: config.moduleUrl, disk: source, id: config.stored, version: 'test', icount: config.printer.icount,
  extraArgs: config.args, restore: location.search === '?resume', ...(files[0] ? { eboardBoot: files[0].data } : {}),
}) : null;
const machine = lasting ? lasting.options : config.printer
  ? await ad5mMachine({
    disk: source, startTime: new Date(config.startTime ?? Date.now()), icount: config.printer.icount, extraArgs: config.args,
    ...(files[0] ? { eboardBoot: files[0].data } : {}),
  })
  : { args: config.args, files, ...(config.disk ? { disk: source } : {}) };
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
    t: performance.now() - t0, console: consoleText, log, diskBytes, events,
    dropped: backend.dropped.deposition,
    phase: backend.status().phase, clocks: backend.clocks(),
    snapshot: s && {
      stage: s.bootStage, vtime: Number(s.vtimeNs) / 1e9, ratio: s.timeRatio, fbSeq: s.fbSeq,
      hotend: s.temp.hotend, inputs: s.inputs, light: s.ledChamber, filament: s.filamentMm, z: s.pos[2],
    },
    regions: backend.mmioRegions().length, stored, resumed: saved !== null || lasting?.restored === true, diskStored, full,
    echoes, stillMs, stopped, usb, digests, digestMs,
    inputs: backend.inputs().map((i) => [String(i.at), i.op, ...i.words] as WireInput),
  };
  stillMs = 0;
  consoleText = '';
  log = '';
  const reply = await (await fetch('/report', { method: 'POST', body: JSON.stringify(body) })).json() as {
    do?: string; text?: string; x?: number; y?: number; down?: boolean; on?: boolean; name?: string; size?: number; keep?: boolean; broken?: boolean; after?: number; fresh?: boolean;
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
    try {
      const state = await backend.saveState();
      log += `[page] state of ${state.data.length} bytes\n`;
      if (reply.keep) {
        const body = await piped(new Blob([state.data as Uint8Array<ArrayBuffer>]).stream(), new CompressionStream('gzip'));
        await fetch('/state', { method: 'POST', body });
      }
      stored = lasting ? await lasting.keep(state, backend.history(), (m) => backend.releaseDisk(m)) : await storeState(key, state.data, { startTime: config.startTime ?? 0, disk: null, history: backend.history() });
    } catch (e) {
      log += `[page] ${String(e)}\n`;
      stored = -1;
    }
  }
  if (reply.do === 'ping') {
    pinged = performance.now();
    backend.consoleInput(new Uint8Array([10]));
  }
  if (reply.do === 'plug') {
    const data = reply.size === undefined ? await (await fetch('/stick')).blob()
      : new Blob([new Uint8Array(reply.size).map((_, i) => (i * 31) >> 8)]);
    const stick = buildUsbStick([{ name: reply.name ?? '', data }]);
    usb = await backend.plugUsb(stick.blob).then(() => 'plugged', String);
  }
  if (reply.do === 'unplug') usb = await backend.unplugUsb().then(() => 'unplugged', String);
  if (reply.do === 'stop') {
    await backend.dispose();
    stopped = true;
  }
  if (reply.do === 'deposits') await fetch('/export/deposits', { method: 'POST', body: new Blob(deposits) });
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
