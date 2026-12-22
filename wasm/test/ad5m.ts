// Boots the ad5m machine in headless Chromium from local files and prints its
// progress. Vendor files stay local: nothing here is part of the site.
// Usage: bun wasm/test/ad5m.ts DISK [-- QEMU arguments]
//   DISK is a raw eMMC image; kernel, device tree, logo and controller firmware
//   are read from it. The controller boards need scripts/build-iap.sh; NO_MCU=1
//   leaves them out. Output goes to .scratch/ad5m-out.
//   BUILD=build/wasm, LIMIT=seconds, STAGE=n to stop at a boot stage,
//   ICOUNT=options, TURBO=1, STEP=seconds between lines
// SPDX-License-Identifier: GPL-2.0-or-later
import { existsSync, mkdirSync } from 'node:fs';
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { type Report, ppm, runVm } from './run';

const split = process.argv.indexOf('--');
const own = process.argv.slice(2, split < 0 ? undefined : split);
const extra = split < 0 ? [] : process.argv.slice(split + 1);
const [disk] = own;
if (!disk) throw new Error('usage: bun wasm/test/ad5m.ts DISK [-- QEMU arguments]');
const env = process.env;
const step = Number(env.STEP ?? 5) * 1000;
const until = Number(env.STAGE ?? 99);

const root = new URL('../..', import.meta.url).pathname;
const iap = `${root}build/iap/eboard_iap_64k.bin`;
if (!env.NO_MCU && !existsSync(iap)) throw new Error('run scripts/build-iap.sh first, or set NO_MCU=1');
const out = `${root}.scratch/ad5m-out`;
mkdirSync(out, { recursive: true });

let consoleText = '';
let log = '';
let next = 0;
let last: Report | null = null;
let from: Report | null = null;
const stages = new Map<number, number>();
const ok = await runVm({
  build: env.BUILD ?? 'build/wasm',
  args: extra,
  printer: { icount: env.ICOUNT ?? DEFAULT_ICOUNT },
  files: env.NO_MCU ? {} : { '/eboard-boot.bin': iap },
  disk,
  turbo: env.TURBO === '1',
  limitMs: Number(env.LIMIT ?? 60) * 1000,
  onReport(r) {
    consoleText += r.console;
    log += r.log;
    last = r;
    const stage = r.snapshot?.stage ?? 0;
    if (!stages.has(stage)) stages.set(stage, r.t);
    if (r.phase === 'error') return 'stop';
    if (stage >= until) return 'stop';
    if (r.t < next) return undefined;
    next = r.t + step;
    const c = r.clocks;
    const p = from?.clocks;
    const mips = c && p && from ? (c.instructions - p.instructions) / (r.t - from.t) / 1000 : 0;
    from = r;
    console.log(`${(r.t / 1000).toFixed(1).padStart(6)} s  ${r.phase} stage ${stage} virtual ${c?.vtimeS.toFixed(2) ?? '-'} s ` +
      `ratio ${r.snapshot?.ratio.toFixed(2) ?? '-'} ${mips.toFixed(0)} Minsn/s fb ${r.snapshot?.fbSeq ?? '-'} ` +
      `disk ${(r.diskBytes / 2 ** 20).toFixed(0)} MiB uart ${r.events.uart} dep ${r.events.deposition} regions ${r.regions}`);
    return { do: 'shot' };
  },
  onShot(rgba) { void Bun.write(`${out}/screen.ppm`, ppm(rgba)); },
});
await Bun.write(`${out}/console.log`, consoleText);
await Bun.write(`${out}/qemu.log`, log);
console.log(`stages: ${[...stages].map(([s, t]) => `${s} at ${(t / 1000).toFixed(1)} s`).join(', ')}`);
if (log) console.log(log.slice(-1500));
console.log(consoleText.slice(-Number(env.TAIL ?? 800)));
const phase = (last as Report | null)?.phase;
process.exit(phase === 'error' || (until !== 99 && !ok) ? 1 : 0);
