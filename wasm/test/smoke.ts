// End-to-end check of the browser build with public files only: boots Linux on
// orangepi-pc, then exercises the console, the ad5m-chunk disk, pause and
// resume, and a machine saved to OPFS and continued after a page reload.
// Needs wasm/build.sh and wasm/bench/fetch.sh. About a minute.
// Usage: bun wasm/test/smoke.ts [BUILD]
// SPDX-License-Identifier: GPL-2.0-or-later
import { workers } from '../bench/common';
import { createHash } from 'node:crypto';
import { type Command, type Report, runVm } from './run';

const root = new URL('../..', import.meta.url).pathname;
const bench = `${root}.scratch/bench/`;
const build = process.argv[2] ?? 'build/wasm';

// Every chunk differs; the last one is short.
const DISK = 16 * 2 ** 20;
const image = new Uint8Array(DISK - 512);
for (let i = 0, x = 1; i < image.length; i++) {
  x = (Math.imul(x, 1103515245) + 12345) >>> 0;
  image[i] = x >>> 16;
}
await Bun.write(`${bench}smoke.img`, image);
const padded = new Uint8Array(DISK);
padded.set(image);
const md5 = createHash('md5').update(padded).digest('hex');

type Step = { name: string; send?: Command; until: (r: Report, output: string) => boolean };
const sh = (name: string, text: string, expected: RegExp): Step =>
  ({ name, send: { do: 'type', text: `${text}\n` }, until: (_, out) => expected.test(out) });
let pausedAt = 0;
let pausedFor = 0;
/** The guest does nothing but wait for input, so all CPUs are idle. */
const idle = (name: string): Step =>
  ({ name, send: { do: 'ping' }, until: (r) => {
    if (r.echoes.length === 0) return false;
    const ms = Math.round(r.echoes.at(-1) ?? 0);
    console.log(`     echo after ${ms} ms, clock still for at most ${Math.round(r.stillMs)} ms`);
    return true;
  } });
let diskRequests = 0;
let atStop = -1;
let browser = 0;
const drop = 'sync; echo 3 > /proc/sys/vm/drop_caches';

const steps: Step[] = [
  { name: 'Linux starts a shell', until: (_, out) => /\n(\/|~) # $/.test(out) },
  sh('console input', 'mount -t devtmpfs d /dev; mount -t proc p /proc; echo $((6*7))x', /\n42x/),
  sh('disk contents', 'md5sum /dev/mmcblk0', new RegExp(`${md5}  /dev`)),
  sh('disk write', `echo twin | dd of=/dev/mmcblk0 bs=1 seek=100000 2>/dev/null; ${drop}; dd if=/dev/mmcblk0 bs=1 skip=100000 count=4 2>/dev/null; echo =`, /\ntwin=/),
  idle('console echo while idle'),
  { name: 'pause', send: { do: 'pause' }, until: (r) => { pausedAt = r.clocks?.vtimeS ?? 0; return r.phase === 'paused'; } },
  { name: 'virtual time stands still', until: (r) => {
    if (r.clocks?.vtimeS !== pausedAt) throw new Error(`time moved from ${pausedAt} to ${r.clocks?.vtimeS}`);
    return ++pausedFor > 4;
  } },
  { name: 'resume', send: { do: 'resume' }, until: (r) => r.phase === 'running' && (r.clocks?.vtimeS ?? 0) > pausedAt },
  sh('shell state', 'V=kept; echo set', /\nset/),
  { name: 'save to OPFS', send: { do: 'save' }, until: (r) => {
    if (r.stored < 0) throw new Error(r.log);
    if (r.stored) console.log(`     state: ${(r.stored / 2 ** 20).toFixed(1)} MiB compressed`);
    return r.stored > 0;
  } },
  { name: 'reload', send: { do: 'reload' }, until: (r) => r.resumed && r.phase === 'running' },
  sh('shell variable after resume', 'echo $V-$V', /\nkept-kept/),
  sh('disk write after resume', `${drop}; dd if=/dev/mmcblk0 bs=1 skip=100000 count=4 2>/dev/null; echo =`, /\ntwin=/),
  sh('long disk read', `${drop}; dd if=/dev/mmcblk0 of=/dev/null bs=1M & echo started`, /\nstarted/),
  { name: 'stop during a disk read ends all workers', send: { do: 'stop' }, until: (r) => {
    if (!r.stopped) return false;
    if (atStop < 0) { atStop = diskRequests; return false; }
    if (diskRequests !== atStop) throw new Error('the disk was read after the stop');
    // The browser ends their threads a little later.
    return workers(browser) === 0;
  } },
  { name: 'a state that does not load is reported', send: { do: 'reload', broken: true }, until: (r) =>
    r.phase === 'error' && log.includes('does not fit') },
];

let step = 0;
let sent = false;
let output = '';
let log = '';
let started = 0;
let failure = '';
await runVm({
  build,
  args: [
    '-M', 'orangepi-pc', '-display', 'none', '-monitor', 'none', '-nic', 'none',
    '-kernel', '/zImage', '-dtb', '/board.dtb', '-initrd', '/initrd.gz',
    '-append', 'console=ttyS0,115200 rdinit=/bin/sh maxcpus=1 quiet',
    '-chardev', 'wasm,id=con', '-serial', 'chardev:con',
    '-icount', 'shift=3,sleep=on,catchup=on',
    '-drive', `if=sd,driver=ad5m-chunk,size=${DISK}`,
  ],
  files: { '/zImage': `${bench}zImage`, '/board.dtb': `${bench}board.dtb`, '/initrd.gz': `${bench}initrd.gz` },
  disk: `${bench}smoke.img`,
  turbo: true,
  onDiskRequest() { diskRequests++; },
  onBrowser(pid) { browser = pid; },
  limitMs: Number(process.env.LIMIT ?? 100) * 1000,
  onReport(r) {
    output += r.console.replaceAll('\r', '');
    log += r.log;
    const s = steps[step];
    if (!s) return 'stop';
    if (r.phase === 'error' && step < steps.length - 1) { failure = 'QEMU stopped'; return 'stop'; }
    if (!sent && s.send) {
      sent = true;
      output = '';
      return s.send;
    }
    try {
      if (!s.until(r, output)) return undefined;
    } catch (e) {
      failure = String(e);
      return 'stop';
    }
    const now = performance.now();
    console.log(`ok   ${s.name}${started ? ` (${((now - started) / 1000).toFixed(1)} s)` : ` at ${(r.t / 1000).toFixed(1)} s`}`);
    started = now;
    step++;
    sent = false;
    return step === steps.length ? 'stop' : undefined;
  },
});
if (step < steps.length) {
  console.log(`FAIL ${steps[step]?.name}: ${failure || 'time limit'}\n--- console\n${output.slice(-1200)}\n--- log\n${log.slice(-1200)}`);
  process.exit(1);
}
console.log(`${steps.length} steps passed`);
