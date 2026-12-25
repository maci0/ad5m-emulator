// Time of small guest programs, one per kind of work, in the browser: which
// kind gets faster or slower with a build, and how it grows with its length.
// Usage: bun wasm/bench/kinds.ts BUILD [CANDIDATE] [--only KIND,...] [--runs N]
//          [--sweep] [--limit S] [--out FILE.jsonl] [--area NAME]
//   One build prints ns per guest instruction; two run alternately and are
//   compared. Every kind runs twice in a boot, and the second time counts, so
//   that the browser has optimised the code. A run takes about 15 s.
//   --sweep   n = 1 to 1e11 loops instead: from 1 on upwards in one boot, up to
//             --limit seconds a step (default 10), then projected. The last
//             measured step is held out and tells the error of the projection.
//   --out     adds results for tools/bench/charts.ts; REV_A, REV_B and MACHINE
// Needs arm-none-eabi-gcc, or that of scripts/build-iap.sh. No vendor files.
// SPDX-License-Identifier: GPL-2.0-or-later
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir, hostname, loadavg } from 'node:os';
import { parseArgs } from 'node:util';
import { isolation, openBrowser } from '../test/run';

const root = new URL('../..', import.meta.url).pathname;

/** In the order of the table in kinds.S: guest instructions per loop, loops of a normal run, largest n of a sweep. */
const KINDS = {
  integer: [10, 2e7, 1e9], flags: [10, 1e7, 1e9], memory: [10, 1e7, 1e9], pages: [10, 1e6, 1e9], branches: [10, 5e6, 1e9],
  calls: [10, 1e6, 1e9], neon: [10, 2e6, 1e9], fill: [10, 1e6, 1e9], double: [10, 1e6, 1e9],
  syscall: [4, 5e5, 1e9], irq: [9, 1e5, 1e9], device: [3, 5e5, 1e9],
  // Two instructions a block, 200 rounds. More blocks do not fit into the code buffer.
  blocks: [400, 5e3, 1e5],
  // As double, after an inexact result. Behind it, because that flag stays set.
  real: [10, 1e6, 1e9],
  words: [21, 5e6, 1e9],
} as const;
type Kind = keyof typeof KINDS;
const NAMES = Object.keys(KINDS) as Kind[];

const { values: v, positionals: builds } = parseArgs({
  allowPositionals: true,
  options: {
    only: { type: 'string' }, runs: { type: 'string', default: '5' }, sweep: { type: 'boolean', default: false }, limit: { type: 'string', default: '10' },
    out: { type: 'string' }, area: { type: 'string', default: 'wasm' },
  },
});
if (builds.length < 1 || builds.length > 2) throw new Error('usage: bun wasm/bench/kinds.ts BUILD [CANDIDATE]');
const only = (v.only?.split(',') ?? NAMES) as Kind[];
const unknown = only.find((k) => !NAMES.includes(k));
if (unknown) throw new Error(`--only ${unknown}: not one of ${NAMES.join(', ')}`);
const runs = Number(v.runs);
const limitS = Number(v.limit);

const out = `${root}.scratch/kinds/`;
mkdirSync(out, { recursive: true });
const pinned = `${process.env.AD5M_CACHE ?? `${homedir()}/.cache/ad5m-emulator`}/toolchains/gcc-arm-none-eabi-10.3-2021.10/bin/arm-none-eabi-gcc`;
const gcc = Bun.which('arm-none-eabi-gcc') ?? (existsSync(pinned) ? pinned : null);
if (!gcc) throw new Error('no arm-none-eabi-gcc: run scripts/build-iap.sh once');
const made = Bun.spawnSync([gcc, '-nostdlib', '-mcpu=cortex-a7', '-mfpu=neon-vfpv4', '-mfloat-abi=hard', '-Wl,-Ttext=0x40100000',
  '-Wl,--build-id=none', '-o', `${out}kinds.elf`, `${root}wasm/bench/kinds.S`], { stderr: 'inherit' });
if (made.exitCode !== 0) process.exit(1);
const elf = Buffer.from(await Bun.file(`${out}kinds.elf`).arrayBuffer());

type Step = readonly [Kind, number];

/** Boots once and returns the seconds of each step. */
async function boot(build: string, plan: readonly Step[], limitMs: number): Promise<number[]> {
  if (plan.length > 500) throw new Error('the plan is too long for kinds.S');
  const image = Buffer.from(elf);
  let at = image.indexOf('PLAN') + 4;
  for (const [kind, n] of plan) {
    at = image.writeUInt32LE(NAMES.indexOf(kind), at);
    at = image.writeUInt32LE(n, at);
  }
  image.fill(0xff, at, at + 8);
  const { promise, resolve, reject } = Promise.withResolvers<[string, number][]>();
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === '/config') {
        return Response.json({ build, args: ['-M', 'orangepi-pc', '-display', 'none', '-monitor', 'none', '-chardev', 'wasm,id=con',
          '-serial', 'chardev:con', '-icount', 'shift=0,sleep=off', '-kernel', '/kinds.elf'] });
      }
      if (pathname === '/kinds.elf') return new Response(image);
      if (pathname === '/result') {
        const r = await req.json() as { marks?: [string, number][]; error?: string };
        if (r.marks) resolve(r.marks);
        else reject(new Error(`${build}: ${r.error}`));
        return new Response('');
      }
      if (pathname.includes('..')) return new Response('', { status: 400 });
      const file = Bun.file(root + (pathname === '/' ? 'wasm/bench/kinds.html' : pathname.slice(1)));
      return await file.exists() ? new Response(file, { headers: isolation }) : new Response('', { status: 404 });
    },
  });
  const timer = setTimeout(() => reject(new Error(`${build}: not done after ${limitMs / 1000} s`)), limitMs);
  const end = await openBrowser(`http://127.0.0.1:${server.port}/`, () => {});
  try {
    const marks = await promise;
    if (marks.map(([c]) => c).join('') !== `${'SE'.repeat(plan.length)}Z`) throw new Error(`${build}: the guest sent ${marks.map(([c]) => c).join('')}`);
    return plan.map((_, i) => (marks[2 * i + 1]![1] - marks[2 * i]![1]) / 1000);
  } finally {
    clearTimeout(timer);
    await end();
    await server.stop(true);
  }
}

const median = (x: readonly number[]): number => {
  const s = [...x].sort((a, b) => a - b);
  return (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2;
};
const percent = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)} %`;
const load = Number((loadavg()[0] ?? 0).toFixed(1));

interface Row { bench: string; unit: string; metric: string; n: number; label: 'M' | 'P' | 'N/A'; reason: string; value: number | null; samples: number[] }
function save(side: number, r: Row): void {
  if (!v.out) return;
  appendFileSync(v.out, `${JSON.stringify({
    ...r, value: r.value === null ? null : Number(r.value.toPrecision(5)), samples: r.samples.map((s) => Number(s.toPrecision(5))),
    area: v.area, role: side ? 'candidate' : 'baseline', revision: (side ? process.env.REV_B : process.env.REV_A) ?? builds[side],
    machine: process.env.MACHINE ?? hostname(), load, date: new Date().toISOString().slice(0, 10), source: 'browser',
  })}\n`);
}

/** seconds[side][kind] of `runs` boots, sides alternating. */
async function alternate(plan: readonly Step[], limitMs: number): Promise<number[][][]> {
  const got: number[][][] = builds.map(() => []);
  for (let r = 0; r < runs; r++) {
    const sides = [...builds.keys()];
    for (const side of r % 2 ? sides.reverse() : sides) {
      got[side]!.push(await boot(builds[side]!, plan, limitMs));
      console.error(`run ${r + 1} of ${runs}, ${builds[side]}`);
    }
  }
  return got;
}

if (!v.sweep) {
  const plan = only.flatMap((k): Step[] => [[k, KINDS[k][1]], [k, KINDS[k][1]]]);
  const got = await alternate(plan, 180_000);
  console.log(`ns per guest instruction, median (min to max) of ${runs}, load ${load}`);
  for (const [i, kind] of only.entries()) {
    const [insns, loops] = KINDS[kind];
    const ns = got.map((side) => side.map((s) => s[2 * i + 1]! / (insns * loops) * 1e9));
    const text = ns.map((s) => `${median(s).toFixed(2)} (${Math.min(...s).toFixed(2)} to ${Math.max(...s).toFixed(2)})`.padEnd(26)).join('');
    const change = ns[1]?.map((s, r) => s / ns[0]![r]! - 1);
    console.log(`${kind.padEnd(10)}${text}${change ? `${percent(median(change))} (${percent(Math.min(...change))} to ${percent(Math.max(...change))})` : ''}`);
    for (const [side, samples] of ns.entries()) save(side, { bench: `guest work: ${kind}`, unit: 'ns/guest instruction', metric: 'time', n: 1, label: 'M', reason: '', value: median(samples), samples });
  }
} else {
  const DECADES = Array.from({ length: 12 }, (_, d) => 10 ** d);
  for (const kind of only) {
    const [insns, loops, most] = KINDS[kind];
    const [, second] = await boot(builds[0]!, [[kind, loops], [kind, loops]], 180_000);
    const sizes = DECADES.filter((n) => n <= most && second! / loops * n < limitS);
    const got = await alternate(sizes.map((n): Step => [kind, n]), 60_000 + sizes.length * limitS * 1000);
    for (const [side, boots] of got.entries()) {
      const at = sizes.map((_, i) => boots.map((b) => b[i]!));
      const value = at.map(median);
      const last = value.length - 1;
      // Linear from the step before the last one; the last one checks it.
      const error = value[last]! / (value[last - 1]! * 10) - 1;
      const each = value[last]! / sizes[last]!;
      const model = `linear from n = ${sizes[last]!.toExponential(0)}; from the step before, that one was ${percent(error)} off`;
      console.log(`${kind}, ${builds[side]}: ${value.map((s) => s.toPrecision(3)).join(' ')} s for 1 to ${sizes[last]!.toExponential(0)} loops, ` +
        `${(each / insns * 1e9).toFixed(2)} ns per guest instruction, error of the projection ${percent(error)}`);
      for (const [i, n] of DECADES.entries()) {
        const row = { bench: `guest work: ${kind}, loops`, unit: 's', metric: 'time', n };
        if (n <= sizes[last]!) save(side, { ...row, label: 'M', reason: '', value: value[i]!, samples: at[i]! });
        else if (n > most && kind === 'blocks') save(side, { ...row, label: 'N/A', reason: 'more code than the buffer of QEMU holds, so it would be compiled again and again', value: null, samples: [] });
        else if (Math.abs(error) > 0.3) save(side, { ...row, label: 'N/A', reason: `over ${limitS} s, and the growth is not linear enough to project`, value: null, samples: [] });
        else save(side, { ...row, label: 'P', reason: model, value: each * n, samples: [] });
      }
    }
  }
}
process.exit(0);
