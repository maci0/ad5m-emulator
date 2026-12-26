// Gate G7: the printer boots in headless Chromium to its home screen with both
// controller boards, klippy gets ready and stays ready, the UI switches the
// chamber light on, and a touch changes the page. Vendor files stay local.
// Usage: bun wasm/test/printer.ts DISK X,Y [-- QEMU arguments]
//   DISK is a raw eMMC image whose root account has no password, because klippy
//   is asked for its state through the console. X,Y is what to touch on the home
//   screen. Needs scripts/build-iap.sh. Screens go to .scratch/printer.
//   BUILD=build/wasm, LIMIT=wall seconds, HOLD=virtual seconds klippy must stay
//   ready, EXTRA=usb,save to go on with a USB stick and a save, reload and
//   resume of the machine, ICOUNT=options, START as in start-options.ts, TURBO=0. Idle time is skipped until klippy is ready.
//   EXTRA=cost measures host seconds per virtual second on the home screen;
//   EXTRA=cost,print also starts the first file of the printer and measures
//   while it prints. EXTRA=camera reads three pictures of the chamber camera.
//   KEEP=FILE writes the last state for wasm/test/cost.ts and ends: after the
//   touch, so on another page. EXTRA=home leaves the touch out. PERF=1 records both with perf into .scratch/printer; it
//   runs our own page without the sandbox.
// SPDX-License-Identifier: GPL-2.0-or-later
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { loadavg } from 'node:os';
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { busiestThread } from '../bench/common';
import { type Command, type Report, ppm, runVm } from './run';
import { writeState } from './start-options';

const split = process.argv.indexOf('--');
const [disk, point] = process.argv.slice(2, split < 0 ? undefined : split);
const [x, y] = (point ?? '').split(',').map(Number);
if (!disk || x === undefined || y === undefined) throw new Error('usage: bun wasm/test/printer.ts DISK X,Y');
const env = process.env;
const root = new URL('../..', import.meta.url).pathname;
const out = `${root}.scratch/printer`;
mkdirSync(out, { recursive: true });
const hold = Number(env.HOLD ?? 60);

const PYTHON = '/opt/Python-3.7.11/bin/python3.7';
const query = Buffer.from(await Bun.file(`${root}tests/soc/klippy_query.py`).bytes()).toString('base64');
// The console takes lines of at most 4095 bytes.
const install = `${PYTHON} -c "import base64;open('/tmp/q.py','wb').write(base64.b64decode('${query}'))"`;

let output = '';
let everything = '';
let log = '';
let last: Report | null = null;
let failure = 'time limit';
let shotName = '';
const screens = new Map<string, Uint8Array>();
const events: string[] = [];
const mark = (what: string, r: Report) => {
  const line = `${what}: ${(r.t / 1000).toFixed(1)} s wall, ${(r.clocks?.vtimeS ?? 0).toFixed(1)} s virtual`;
  events.push(line);
  console.log(`${line}, load ${loadavg()[0]?.toFixed(0)}`);
};

type Step = { name: string; send?: () => Command; until: (r: Report) => boolean };
let since = 0;
let realFrom: Report | null = null;
const wait = (name: string, virtual: number): Step => ({
  name, until: (r) => {
    const now = r.clocks?.vtimeS ?? 0;
    since ||= now;
    if (now - since < virtual) return false;
    since = 0;
    return true;
  },
});
const shell = (name: string, text: string, done: RegExp): Step => ({
  name, send: () => { output = ''; return { do: 'type', text: `${text}\n` }; }, until: () => done.test(output),
});
const shot = (name: string): Step => ({
  name: `screen ${name}`, send: () => { shotName = name; return { do: 'shot' }; }, until: () => screens.has(name),
});
const states: string[] = [];
const ask = (wanted: boolean): Step => ({
  name: 'klippy asked', send: () => { output = ''; return { do: 'type', text: `${PYTHON} /tmp/q.py; echo EN""D\n` }; },
  until: () => {
    if (!/\nEND/.test(output)) return false;
    const state = /KLIPPY \{.*?"state": "(\w+)"/.exec(output)?.[1] ?? 'no answer';
    states.push(state);
    if (wanted && state !== 'ready') throw new Error(`klippy is ${state}`);
    return true;
  },
});
const outcome = (r: Report, wanted: string) => {
  if (r.usb && r.usb !== wanted && !['plugged', 'unplugged'].includes(r.usb)) throw new Error(r.usb);
  return r.usb === wanted;
};
const extra = (env.EXTRA ?? '').split(',');
let browser = 0;
/** CPU time of the thread that runs all guest CPUs, over 20 virtual seconds. */
const cost = (name: string): Step => {
  let from = { v: 0, cpu: 0, t: 0, load: 0 };
  return {
    name: `cost ${name}`,
    send: () => {
      const { tid, cpu } = busiestThread(browser);
      from = { v: last?.clocks?.vtimeS ?? 0, cpu, t: last?.t ?? 0, load: loadavg()[0] ?? 0 };
      if (env.PERF) {
        Bun.spawn(['perf', 'record', '-q', '-g', '-F', '999', '-t', tid, '-o', `${out}/perf-${name}.data`,
          '--', 'sleep', '15'], { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' });
      }
      return { do: 'turbo', on: false };
    },
    until: (r) => {
      const v = (r.clocks?.vtimeS ?? 0) - from.v;
      if (v < 20) return false;
      console.log(`${name}: ${((busiestThread(browser).cpu - from.cpu) / v).toFixed(2)} host CPU s per virtual s, ` +
        `ratio ${(v / (r.t - from.t) * 1000).toFixed(2)}, load ${from.load.toFixed(0)}`);
      return true;
    },
  };
};
const tap = (name: string, tx: number, ty: number): Step[] => [
  { name, send: () => ({ do: 'touch', x: tx, y: ty, down: true }), until: () => true },
  wait('', 0.3),
  { name: '', send: () => ({ do: 'touch', x: tx, y: ty, down: false }), until: () => true },
  wait('', 5),
];
/** The taps of tools/bridge/record-boot.ts. */
const printSteps: Step[] = [
  ...tap('list of files', 40, 176), ...tap('first file', 180, 200), shot('file'),
  ...tap('print', 430, 404),
  // The nozzle is cleaned hot, cools down to 140 degrees and heats up again.
  { name: 'nozzle hot', send: () => ({ do: 'turbo', on: true }), until: (r) => (r.snapshot?.hotend ?? 0) > 200 },
  { name: 'nozzle clean', until: (r) => (r.snapshot?.hotend ?? 999) < 150 },
  { name: 'hot for the print', until: (r) => (r.snapshot?.hotend ?? 0) > 210 },
  wait('print under way', 40),
  { name: 'real time', send: () => ({ do: 'turbo', on: false }), until: () => true },
  wait('printing', 10), shot('printing'),
];
const FILE = 5_000_001;
const md5 = createHash('md5').update(new Uint8Array(FILE).map((_, i) => (i * 31) >> 8)).digest('hex');
const usbSteps: Step[] = [1, 2].flatMap((n) => [
  { name: `stick plugged, ${n}`, send: () => ({ do: 'plug', name: 'square.gcode', size: FILE }), until: (r) => outcome(r, 'plugged') },
  // The UI may have mounted it already, with these options (tests/usb/stick.test.ts).
  shell(`stick read, ${n}`, 'for i in 1 2 3 4 5 6 7 8 9; do [ -b /dev/sda1 ] && break; sleep 1; done; sleep 3; ' +
    'grep -q " /media " /proc/mounts || mount -t vfat -o codepage=936,iocharset=utf8 /dev/sda1 /media; ' +
    'md5sum /media/*; echo EN""D', new RegExp(`${md5}[^]*\\nEND`)),
  { name: `stick unplugged, ${n}`, send: () => ({ do: 'unplug' }), until: (r) => outcome(r, 'unplugged') },
  shell(`stick gone, ${n}`, 'sleep 2; umount /media; [ -b /dev/sda ] || echo GO""NE', /\nGONE/),
] satisfies Step[]);
const made: string[] = [];
const capture = Buffer.from(await Bun.file(`${root}tests/usb/guest_capture.py`).bytes()).toString('base64');
const cameraSteps: Step[] = [
  // In pieces: a console line holds 4095 bytes.
  ...(capture.match(/.{1,3000}/g) ?? []).map((part, i) =>
    shell('', `echo ${part} >${i ? '>' : ''} /tmp/c.b64; echo EN""D`, /\nEND/)),
  shell('camera read', `base64 -d /tmp/c.b64 > /tmp/c.py || ${PYTHON} -c "import base64;` +
    `open('/tmp/c.py','wb').write(base64.b64decode(open('/tmp/c.b64').read()))"; ` +
    `${PYTHON} /tmp/c.py 3; echo EN""D`, /\nEND/),
  { name: 'pictures equal', until: () => {
    const got = [...output.matchAll(/^[\d.]+ \d+ ([0-9a-f]{32})$/gm)].map((m) => m[1]);
    if (got.length !== 3 || got.some((h) => !h || !made.includes(h))) {
      throw new Error(`pictures: guest ${got.join(' ')}, page ${made.join(' ')}`);
    }
    return true;
  } },
];
const keepSteps: Step[] = [{
  name: 'state kept', send: () => ({ do: 'save', keep: true }), until: (r) => {
    if (r.stored < 0) throw new Error(r.log);
    return r.stored > 0;
  },
}];
const saveSteps: Step[] = [
  shell('shell variable set', 'V=kept; echo EN""D', /\nEND/),
  { name: 'saved', send: () => ({ do: 'save' }), until: (r) => {
    if (r.stored < 0) throw new Error(r.log);
    if (r.stored) console.log(`state: ${(r.stored / 2 ** 20).toFixed(1)} MiB compressed`);
    return r.stored > 0;
  } },
  { name: 'reloaded and running', send: () => ({ do: 'reload' }), until: (r) => r.resumed && r.phase === 'running' },
  { name: 'real time after resume', send: () => ({ do: 'turbo', on: false }), until: (r) => { realFrom = r; return true; } },
  shell('same shell', 'echo $V-$V', /\nkept-kept/),
  { name: 'boot stage kept', until: (r) => {
    if ((r.snapshot?.stage ?? 0) < 7) throw new Error(`boot stage ${r.snapshot?.stage} after the reload`);
    return true;
  } },
  ask(true),
];
const steps: Step[] = [
  { name: 'login prompt', until: () => /login:/.test(output) },
  { name: 'UI draws', until: (r) => (r.snapshot?.stage ?? 0) >= 6 },
  { name: 'Klipper has both boards', until: (r) => (r.snapshot?.stage ?? 0) >= 7 },
  shell('root shell', 'root', /\n.*# $/),
  shell('query installed', `${install}; echo EN""D`, /\nEND/),
  { name: 'klippy ready', until: () => states.at(-1) === 'ready' },
  { name: 'real time from here', send: () => ({ do: 'turbo', on: false }), until: (r) => { realFrom = r; return true; } },
  wait('home screen settled', 20),
  // At shift=1 and above the UI sends its command before Klipper is ready (docs/running.md).
  ...(env.ICOUNT ? [] : [{ name: 'light checked', until: () => {
    if (!light) throw new Error('the chamber light is off');
    return true;
  } }]),
  shot('home'),
  ...(extra.includes('cost') ? [cost('idle')] : []),
  ...(extra.includes('home') ? [] : [
    { name: 'touch', send: () => ({ do: 'touch', x, y, down: true }), until: () => true },
    wait('touch held', 0.3),
    { name: 'release', send: () => ({ do: 'touch', x, y, down: false }), until: () => true },
    wait('page opened', 5),
    shot('touched'),
  ] satisfies Step[]),
  ...(extra.includes('print') ? printSteps : []),
  ...(extra.includes('print') && extra.includes('cost') ? [cost('print')] : []),
  ...(extra.includes('camera') ? cameraSteps : []),
  ...(env.KEEP ? keepSteps : []),
  ...(extra.includes('usb') ? usbSteps : []),
  ...(extra.includes('save') ? saveSteps : []),
  // The clock of a machine that was kept stands.
  ...Array.from({ length: env.KEEP ? 0 : Math.ceil(hold / 20) }, () => [wait('', 20), ask(true)]).flat(),
];

let step = 0;
/** The lamp in the twin region, not the button on the screen. */
let light = false;
let picture = false;
let sent = false;
/** 'klippy ready' polls with this step. */
let polling: { step: Step; sent: boolean } | null = null;
await runVm({
  build: env.BUILD ?? 'build/wasm',
  args: split < 0 ? [] : process.argv.slice(split + 1),
  printer: { icount: env.ICOUNT ?? DEFAULT_ICOUNT },
  files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` },
  disk,
  onPicture: (jpeg) => { made.push(createHash('md5').update(jpeg).digest('hex')); },
  onState: (gz, start) => { if (env.KEEP) writeState(env.KEEP, gz, start); },
  onBrowser: (pid) => { browser = pid; },
  turbo: env.TURBO !== '0',
  limitMs: Number(env.LIMIT ?? 240) * 1000,
  onReport(r) {
    const text = r.console.replaceAll('\r', '');
    output += text;
    everything += text;
    log += r.log;
    last = r;
    if (!picture && (r.snapshot?.fbSeq ?? 0) > 0) { picture = true; mark('first picture', r); }
    const now = (r.snapshot?.light ?? 0) > 0;
    if (now !== light) mark(`chamber light ${now ? 'on' : 'off'}`, r);
    light = now;
    if (r.phase === 'error') { failure = 'QEMU stopped'; return 'stop'; }
    const s = steps[step];
    if (!s) return 'stop';
    try {
      if (s.name === 'klippy ready' && !s.until(r)) {
        polling ??= { step: ask(false), sent: false };
        if (!polling.sent) { polling.sent = true; return polling.step.send?.(); }
        if (polling.step.until(r)) polling = null;
        return undefined;
      }
      if (s.send && !sent) { sent = true; return s.send(); }
      if (!s.until(r)) {
        // A shot is only sent for a frame the page has not sent before.
        return s.name.startsWith('screen') ? s.send?.() : undefined;
      }
    } catch (e) {
      failure = String(e);
      return 'stop';
    }
    if (s.name) mark(s.name, r);
    sent = false;
    return ++step === steps.length ? 'stop' : undefined;
  },
  onShot(rgba) { screens.set(shotName, rgba); void Bun.write(`${out}/${shotName}.ppm`, ppm(rgba)); },
});
await Bun.write(`${out}/console.log`, everything);
await Bun.write(`${out}/qemu.log`, log);
const c = (last as Report | null)?.clocks;
if (c && !(last as Report | null)!.resumed) {
  const wall = (last as Report | null)!.t / 1000;
  console.log(`virtual ${c.vtimeS.toFixed(1)} s in ${wall.toFixed(1)} s: ratio ${(c.vtimeS / wall).toFixed(2)}, ` +
    `${(c.instructions / wall / 1e6).toFixed(0)} M instructions/s`);
}
console.log(`klippy: ${states.join(' ')}`);
console.log(`chamber light at the end: ${light ? 'on' : 'off'}`);
const from = realFrom as Report | null;
if (from?.clocks && c) {
  const wall = ((last as Report | null)!.t - from.t) / 1000;
  console.log(`with real time: ${(c.vtimeS - from.clocks.vtimeS).toFixed(1)} s virtual in ${wall.toFixed(1)} s, ` +
    `ratio ${((c.vtimeS - from.clocks.vtimeS) / wall).toFixed(2)}`);
}
const [home, touched] = [screens.get('home'), screens.get('touched')];
let changed = 0;
if (home && touched) for (let i = 0; i < home.length; i += 4) if (home[i] !== touched[i] || home[i + 1] !== touched[i + 1]) changed++;
if (!extra.includes('home')) console.log(`pixels changed by the touch: ${changed}`);
if (step < steps.length || (!extra.includes('home') && changed < 800 * 480 / 10)) {
  console.log(`FAIL ${steps[step]?.name || 'touch'}: ${failure}\n${everything.slice(-1000)}\n${log.slice(-1000)}`);
  process.exit(1);
}
console.log('PASS');
