// Host cost of one virtual second from a saved machine, so that builds and
// options are compared at the same point of the same print. The state has to
// come from a build with the same devices. ab.ts compares two builds.
// Usage: bun wasm/test/cost.ts STATE DISK [-- QEMU arguments]
//   STATE is written by `KEEP=STATE bun wasm/test/printer.ts ...` from the same
//   DISK. BUILD=build/wasm, WARM=5 and SPAN=30 virtual seconds before and
//   during the measurement, PERF=file for a perf recording of its first 15 s.
//   COUNT=1 also counts the instructions and cycles of the thread with perf stat:
//   on a busy host the instructions compare builds better than CPU time does.
// SPDX-License-Identifier: GPL-2.0-or-later
import { measure } from './measure';

const split = process.argv.indexOf('--');
const [state, disk] = process.argv.slice(2, split < 0 ? undefined : split);
if (!state || !disk) throw new Error('usage: bun wasm/test/cost.ts STATE DISK [-- QEMU arguments]');
const env = process.env;

let counter: Bun.Subprocess<'ignore', 'ignore', 'pipe'> | null = null;
const c = await measure({
  build: env.BUILD ?? 'build/wasm', disk, state,
  warm: Number(env.WARM ?? 5), span: Number(env.SPAN ?? 30),
  ...(env.ICOUNT && { icount: env.ICOUNT }),
  args: split < 0 ? [] : process.argv.slice(split + 1),
  limitMs: Number(env.LIMIT ?? 240) * 1000,
  onStart(tid) {
    if (env.COUNT) {
      counter = Bun.spawn(['perf', 'stat', '-x', ',', '-e', 'instructions:u,cycles:u', '-t', tid],
        { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    }
    if (env.PERF) {
      Bun.spawn(['perf', 'record', '-q', '-g', '-F', '999', '-t', tid, '-o', env.PERF, '--', 'sleep', '15'],
        { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    }
  },
});
let line = `from ${c.fromS.toFixed(1)} s, ${c.virtualS.toFixed(1)} s virtual: ${(c.cpuS / c.virtualS).toFixed(3)} host CPU s per ` +
  `virtual s, ratio ${(c.virtualS / c.wallS).toFixed(2)}, ` +
  `${(c.instructions / c.virtualS / 1e6).toFixed(0)} M instructions per virtual s, ` +
  `filament ${c.filamentFrom.toFixed(1)} + ${c.filamentMm.toFixed(1)} mm at z ${c.z.toFixed(2)}, load ${c.load.toFixed(0)}`;
if (counter) {
  const p = counter as Bun.Subprocess<'ignore', 'ignore', 'pipe'>;
  p.kill('SIGINT');
  await p.exited;
  const rows = (await new Response(p.stderr).text()).trim().split('\n').map((l) => Number(l.split(',')[0]) / 1e9);
  line += `, ${rows.map((n) => (n / c.virtualS).toFixed(3)).join(' G instructions and ')} G cycles per virtual s`;
}
console.log(line);
process.exit(0);
