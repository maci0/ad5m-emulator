// Boot the benchmark image on the native build and print the time of each
// console marker. Usage: bun wasm/bench/native.ts [extra qemu arguments]
import { MARKERS, benchArgs, report } from './common.ts';

const root = new URL('../..', import.meta.url).pathname;
const qemu = process.env.QEMU ?? `${root}build/native/qemu-system-arm`;
const limit = Number(process.env.LIMIT ?? 60) * 1000;

const t0 = performance.now();
const proc = Bun.spawn([qemu, ...benchArgs(`${root}.scratch/bench/`), ...process.argv.slice(2)], {
  stdin: 'ignore', stdout: 'pipe', stderr: 'inherit',
});
const timer = setTimeout(() => proc.kill(), limit);
let text = '';
const seen = new Map<string, number>();
for await (const chunk of proc.stdout) {
  text += new TextDecoder().decode(chunk);
  for (const m of MARKERS) {
    if (!seen.has(m) && text.includes(m)) seen.set(m, performance.now() - t0);
  }
  if (seen.has('BENCH end')) break;
}
clearTimeout(timer);
proc.kill();
await Bun.write(`${root}.scratch/bench/native.log`, text);
report('native', seen);
process.exit(seen.has('BENCH end') ? 0 : 1);
