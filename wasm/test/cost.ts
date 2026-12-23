// Host cost of one virtual second from a saved machine, so that builds and
// options are compared at the same point of the same print. The state has to
// come from a build with the same devices.
// Usage: bun wasm/test/cost.ts STATE DISK [-- QEMU arguments]
//   STATE is written by `KEEP=STATE bun wasm/test/printer.ts ...` from the same
//   DISK. BUILD=build/wasm, WARM=5 and SPAN=30 virtual seconds before and
//   during the measurement, PERF=file for a perf recording of its first 15 s.
//   COUNT=1 also counts the instructions and cycles of the thread with perf stat:
//   on a busy host the instructions compare builds better than CPU time does.
// SPDX-License-Identifier: GPL-2.0-or-later
import { loadavg } from 'node:os';
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { busiestThread } from '../bench/common';
import { runVm } from './run';

const split = process.argv.indexOf('--');
const [state, disk] = process.argv.slice(2, split < 0 ? undefined : split);
if (!state || !disk) throw new Error('usage: bun wasm/test/cost.ts STATE DISK [-- QEMU arguments]');
const env = process.env;
const root = new URL('../..', import.meta.url).pathname;
const [warm, span] = [Number(env.WARM ?? 5), Number(env.SPAN ?? 30)];

let browser = 0;
let start = -1;
let from: { v: number; t: number; cpu: number; insns: number; mm: number } | null = null;
let line = '';
let counter: Bun.Subprocess<'ignore', 'ignore', 'pipe'> | null = null;
let log = '';
let virtual = 1;
await runVm({
  build: env.BUILD ?? 'build/wasm',
  args: split < 0 ? [] : process.argv.slice(split + 1),
  printer: { icount: env.ICOUNT ?? DEFAULT_ICOUNT },
  files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` },
  disk, state,
  limitMs: Number(env.LIMIT ?? 240) * 1000,
  onBrowser: (pid) => { browser = pid; },
  onReport(r) {
    log += r.log;
    if (r.phase === 'error') return 'stop';
    if (r.phase !== 'running' || !r.clocks) return undefined;
    const v = r.clocks.vtimeS;
    if (start < 0) start = v;
    if (v - start < warm) return undefined;
    const mm = r.snapshot?.filament ?? 0;
    const { tid, cpu } = busiestThread(browser);
    if (!from) {
      if (env.COUNT) {
        counter = Bun.spawn(['perf', 'stat', '-x', ',', '-e', 'instructions:u,cycles:u', '-t', tid],
          { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
      }
      from = { v, t: r.t, cpu, insns: r.clocks.instructions, mm };
      if (env.PERF) {
        Bun.spawn(['perf', 'record', '-q', '-g', '-F', '999', '-t', tid, '-o', env.PERF, '--', 'sleep', '15'],
          { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
      }
      return undefined;
    }
    const d = v - from.v;
    if (d < span) return undefined;
    virtual = d;
    counter?.kill('SIGINT');
    line = `from ${from.v.toFixed(1)} s, ${d.toFixed(1)} s virtual: ${((cpu - from.cpu) / d).toFixed(3)} host CPU s per ` +
      `virtual s, ratio ${(d / (r.t - from.t) * 1000).toFixed(2)}, ` +
      `${((r.clocks.instructions - from.insns) / d / 1e6).toFixed(0)} M instructions per virtual s, ` +
      `filament ${from.mm.toFixed(1)} + ${(mm - from.mm).toFixed(1)} mm at z ${(r.snapshot?.z ?? 0).toFixed(2)}, load ${loadavg()[0]?.toFixed(0)}`;
    return 'stop';
  },
});
if (counter) {
  const c = counter as Bun.Subprocess<'ignore', 'ignore', 'pipe'>;
  await c.exited;
  const rows = (await new Response(c.stderr).text()).trim().split('\n').map((l) => Number(l.split(',')[0]) / 1e9);
  line += `, ${rows.map((n) => (n / virtual).toFixed(3)).join(' G instructions and ')} G cycles per virtual s`;
}
console.log(line || `FAIL\n${log.slice(-1500)}`);
process.exit(line ? 0 : 1);
