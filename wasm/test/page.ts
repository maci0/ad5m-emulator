// Test page: runs the machine described by /config behind WasmBackend and
// reports to wasm/test/run.ts every 250 ms.
// SPDX-License-Identifier: GPL-2.0-or-later
import { WasmBackend } from '../../web/src/twin/wasm-backend';
import { loadState, stateKey, storeState } from '../../web/src/vm/state-store';
import { buildUsbStick } from '../../web/src/disk/usb-stick';
import { ad5mMachine } from '../../web/src/vm/ad5m';
import type { Report, TestConfig } from './run';

const config = await (await fetch('/config')).json() as TestConfig;
const t0 = performance.now();
let consoleText = '';
let log = '';
let diskBytes = 0;
const events = { deposition: 0, uart: 0, mmio: 0 };
const decoder = new TextDecoder();

const files = await Promise.all(config.files.map(async (path) =>
  ({ path, data: new Uint8Array(await (await fetch(`/file${path}`)).arrayBuffer()) })));
const key = await stateKey(config.moduleUrl, config.args);
const piped = (s: ReadableStream, how: CompressionStream | DecompressionStream) =>
  new Response(s.pipeThrough(how)).arrayBuffer();
const found = config.resume
  ? new Uint8Array(await piped((await fetch('/state')).body!, new DecompressionStream('gzip')))
  : location.search ? await loadState(key) : null;
const saved = location.search === '?broken' ? found?.slice(0, found.length / 2) ?? null : found;

if (location.search && !saved) log += '[page] no saved state\n';
let stored = 0;
const source = { kind: 'url' as const, url: '/disk', size: config.disk };
const machine = config.printer
  ? await ad5mMachine({
    disk: source, icount: config.printer.icount, extraArgs: config.args,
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
  chamberPicture,
});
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
    phase: backend.status().phase, clocks: backend.clocks(),
    snapshot: s && {
      stage: s.bootStage, vtime: Number(s.vtimeNs) / 1e9, ratio: s.timeRatio, fbSeq: s.fbSeq,
      hotend: s.temp.hotend, inputs: s.inputs, light: s.ledChamber, filament: s.filamentMm, z: s.pos[2],
    },
    regions: backend.mmioRegions().length, stored, resumed: saved !== null,
    echoes, stillMs, stopped, usb,
  };
  stillMs = 0;
  consoleText = '';
  log = '';
  const reply = await (await fetch('/report', { method: 'POST', body: JSON.stringify(body) })).json() as {
    do?: string; text?: string; x?: number; y?: number; down?: boolean; on?: boolean; name?: string; size?: number; keep?: boolean; broken?: boolean;
  };
  if (reply.do === 'pause') backend.pause();
  if (reply.do === 'resume') backend.resume();
  if (reply.do === 'turbo') backend.setTurbo(reply.on ?? false);
  if (reply.do === 'save') {
    try {
      const state = await backend.saveState();
      log += `[page] state of ${state.length} bytes\n`;
      if (reply.keep) {
        const body = await piped(new Blob([state as Uint8Array<ArrayBuffer>]).stream(), new CompressionStream('gzip'));
        await fetch('/state', { method: 'POST', body });
      }
      stored = await storeState(key, state);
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
    const data = new Uint8Array(reply.size ?? 0).map((_, i) => (i * 31) >> 8);
    const stick = buildUsbStick([{ name: reply.name ?? '', data: new Blob([data]) }]);
    usb = await backend.plugUsb(stick.blob).then(() => 'plugged', String);
  }
  if (reply.do === 'unplug') usb = await backend.unplugUsb().then(() => 'unplugged', String);
  if (reply.do === 'stop') {
    await backend.dispose();
    stopped = true;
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
