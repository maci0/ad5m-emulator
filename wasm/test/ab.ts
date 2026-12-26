// Compares builds in the browser, from the same points. Each build runs at the
// same time as the base, in a browser of its own, and so does the base again,
// which shows the noise. The order of the pairs in a round is random.
// Usage: bun wasm/test/ab.ts BASE [BUILD...] [POINT...] [--rounds N] [--seed N] [--span S] [--warm S]
//          [--log FILE] [--disk FILE] [--out FILE.jsonl] [--area NAME] [-- QEMU arguments of all but the base]
//        bun wasm/test/ab.ts --join FILE...
//   BASE, BUILD  directories of builds, as build/wasm; BASE alone measures the noise
//   POINT        menu (the home screen), settings, print (.scratch/speed/NAME.state, see wasm/bench/prepare.sh),
//                a FILE.state, or boot, the way from power on. Default: menu print
//   --rounds N   default 12. The change counts by the rule below, never by a few pairs.
//   --seed N     of the order, printed. Default: from the clock
//   --alone      one run at a time, the base twice a round. For a computer with fewer than 4 processors or
//                8 GB, and for guests on several threads. It needs about 6 times as many rounds.
//   --span S     measured virtual seconds, default 20, for boot 30
//   --warm S     virtual seconds before that, default 4, for boot none
//   --log FILE   gets every run as soon as it ended, default .scratch/ab/BUILDS.jsonl. If it is there, the
//                series goes on where it stopped (with its seed); more --rounds make it longer.
//   --join       results of several logs together, also of several machines
//   START        start options for all builds, see start-options.ts. The arguments of QEMU are in the log.
//   --out        adds results for tools/bench/charts.ts; REV_A names the base, REV_B the builds
//                (with commas), MACHINE the computer
// CHROME, CHROME_ARGS=--no-sandbox and BROWSER=firefox as for the other tests.
// CHROME_ARGS_B replaces CHROME_ARGS for all but the base: with a flag of V8 the
// same build shows what a change could bring at most. No page can set such a flag.
//
// Why in pairs: what slows a run lasts for minutes and hits the whole computer.
// Runs of one build one after the other differed by 4.8 %, two at the same time
// by 1.9 % (standard deviation, print, docs/perf/wasm-profile.md). A change holds
// on a machine after at least 12 rounds if the 95 % interval of its median leaves
// out 0 and it is larger than that of the base against itself; it is accepted if
// that is so on two machines. The rows for the thread and the browser decide: with
// eight rows a series, one in a few series has an equal build that holds in one.
// SPDX-License-Identifier: GPL-2.0-or-later
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { availableParallelism, hostname, loadavg } from 'node:os';
import { basename, dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { BASES, type Change, type Run, LEAST, compare, holds, median, order, parseRuns } from '../../tools/bench/rounds';
import { type Cost, measure } from './measure';
import { shownBy } from './screen';
import { checkState, startOf, textOf } from './start-options';

const root = new URL('../..', import.meta.url).pathname;
const split = process.argv.indexOf('--');
const { values: v, positionals } = parseArgs({
  args: process.argv.slice(2, split < 0 ? undefined : split), allowPositionals: true,
  options: {
    rounds: { type: 'string', default: '12' }, seed: { type: 'string' }, span: { type: 'string' }, warm: { type: 'string' }, log: { type: 'string' },
    join: { type: 'boolean', default: false }, alone: { type: 'boolean', default: false }, disk: { type: 'string', default: `${root}.scratch/speed/test.img` }, out: { type: 'string' }, area: { type: 'string', default: 'wasm' },
  },
});
const METRICS = {
  'thread CPU': { unit: 's/virtual s', of: (c: Cost) => c.cpuS / c.virtualS },
  'browser CPU': { unit: 's/virtual s', of: (c: Cost) => c.browserS / c.virtualS },
  'wall time': { unit: 's/virtual s', of: (c: Cost) => c.wallS / c.virtualS },
  'resident memory': { unit: 'MB', of: (c: Cost) => c.rss / 1e6 },
} as const;
const percent = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)} %`;
const range = (c: Change['both']) => `${percent(c.change)} (${percent(c.low)} to ${percent(c.high)})`;

function print(runs: readonly Run[]): void {
  for (const point of new Set(runs.map((r) => r.point))) {
    const here = runs.filter((r) => r.point === point);
    const [first] = here;
    if (!first) continue;
    console.log(`\n${point}, ${first.settings}, ${[...new Set(here.map((r) => r.machine))].join(' and ')}`);
    for (const [metric, { unit }] of Object.entries(METRICS)) {
      const r = compare(here, metric);
      const digits = unit === 'MB' ? 0 : 3;
      console.log(`${metric}, ${unit}: ${r.rounds} full rounds${r.skipped ? `, ${r.skipped} not complete and left out` : ''}. Changes are medians of the rounds with their 95 % interval.`);
      for (const name of new Set(here.map((x) => x.name))) {
        const x = here.filter((y) => y.name === name).map((y) => y.values[metric]!);
        const change = r.changes.find((c) => c.name === name);
        const text = name === BASES[1] ? `${range(r.bases)}  the base against itself`
          : change ? `${range(change.both)}  ${first.pair ? '' : `against each base ${percent(change.againstFirst)}, ${percent(change.againstSecond)}: `}${r.rounds < LEAST ? `fewer than ${LEAST} rounds prove nothing` : holds(change, r) ? 'holds here' : 'not shown'}` : '';
        console.log(`  ${name.padEnd(24)}${`${median(x).toFixed(digits)} (${Math.min(...x).toFixed(digits)} to ${Math.max(...x).toFixed(digits)})`.padEnd(28)}${text}`);
      }
    }
  }
}

if (v.join) {
  if (positionals.length === 0) throw new Error('usage: bun wasm/test/ab.ts --join FILE...');
  const files = positionals.map((f) => parseRuns(readFileSync(f, 'utf8'), f));
  if (files.length > 1) for (const [i, runs] of files.entries()) { console.log(`\n== ${positionals[i]}`); print(runs); }
  if (files.length > 1) console.log('\n== all together');
  print(files.flat());
  process.exit(0);
}

const isPoint = (p: string) => ['menu', 'settings', 'print', 'boot'].includes(p) || p.endsWith('.state');
const builds = positionals.filter((p) => !isPoint(p)).map((p) => p.replace(/\/+$/, ''));
const given = positionals.filter(isPoint);
const [base, ...others] = builds;
if (!base) throw new Error('usage: bun wasm/test/ab.ts BASE [BUILD...] [menu|settings|print|boot|FILE.state...] [--rounds N]');
if (new Set(others).size < others.length) throw new Error('a build is named twice');
const points = given.length > 0 ? given : ['menu', 'print'];
const rounds = Number(v.rounds);
if (!Number.isInteger(rounds) || rounds < 1) throw new Error(`--rounds ${v.rounds}`);
const stateOf = (p: string): string | null => {
  if (p === 'boot') return null;
  const path = p.endsWith('.state') ? p : `${root}.scratch/speed/${p}.state`;
  if (!existsSync(path)) throw new Error(`${path} not found: wasm/bench/prepare.sh makes it`);
  return path;
};
const dirOf = new Map<string, string>([[BASES[0], base], [BASES[1], base], ...others.map((o): [string, string] => [o, o])]);
const names = [...dirOf.keys()];
const extra = split < 0 ? [] : process.argv.slice(split + 1);
const flags = { base: process.env.CHROME_ARGS ?? '', others: process.env.CHROME_ARGS_B ?? process.env.CHROME_ARGS ?? '' };
/** Files of the build, and for a candidate what else differs from the base. */
const idOf = (name: string): string => {
  const h = new Bun.CryptoHasher('sha256');
  for (const f of ['qemu-system-arm.wasm', 'qemu-system-arm.js']) h.update(readFileSync(`${root}${dirOf.get(name)}/${f}`));
  const own = dirOf.get(name) !== base || !BASES.some((b) => b === name);
  return h.digest('hex').slice(0, 12) + (own && (extra.length > 0 || flags.others !== flags.base) ? ` ${flags.others} ${extra.join(' ')}`.trimEnd() : '');
};
const ids = new Map(names.map((n) => [n, idOf(n)]));
const machine = process.env.MACHINE ?? hostname();
/** Every build starts as a visitor's new printer of it, the base too. From a saved machine all have to start as that did. */
const starts = new Map(names.map((n) => [n, startOf(dirOf.get(n)!)]));
for (const p of points) {
  const state = stateOf(p);
  if (state !== null) for (const start of starts.values()) checkState(state, start);
}
const startText = [...new Set([...starts.values()].map(textOf))].join(' and ');
/** The page that a point has to show. It is in the settings of a run. */
const PAGE: Readonly<Record<string, string>> = { menu: 'home', settings: 'settings', print: 'print' };
const pages = new Map<string, string>();
for (const p of points) {
  const state = stateOf(p);
  if (state !== null) pages.set(p, (await shownBy(base, state, v.disk, PAGE[p])).page);
}
const settingsOf = (p: string) => `${process.env.BROWSER ?? 'chromium'}, warm ${Number(v.warm ?? (p === 'boot' ? 0 : 4))}, span ${Number(v.span ?? (p === 'boot' ? 30 : 20))}${v.alone ? '' : ', in pairs'}, start ${startText}${pages.has(p) ? `, page ${pages.get(p)}` : ''}`;
const pointName = (p: string) => basename(p, '.state');
const sums = new Map(points.map((p) => {
  const file = stateOf(p);
  return [p, file === null ? undefined : new Bun.CryptoHasher('sha256').update(readFileSync(file)).digest('hex').slice(0, 12)] as const;
}));

const log = v.log ?? `${root}.scratch/ab/${builds.map((b) => basename(b)).join('-')}.jsonl`;
mkdirSync(dirname(log), { recursive: true });
const runs = existsSync(log) ? parseRuns(readFileSync(log, 'utf8'), log) : [];
const [before] = runs;
const seed = before ? Number(before.series.split(' ')[1]) : Number(v.seed ?? Date.now() % 1e6);
if (!Number.isInteger(seed) || (before && v.seed && Number(v.seed) !== seed)) throw new Error(`${log} has seed ${seed}, not ${v.seed}`);
const series = before?.series ?? `seed ${seed} ${new Date().toISOString().slice(0, 19)}`;
for (const r of runs) {
  if (r.machine !== machine) throw new Error(`${log} is from ${r.machine}: use another --log here and --join them`);
  if (ids.get(r.name) !== r.build) throw new Error(`${log} has another build as ${r.name}: use another --log`);
  const p = points.find((x) => pointName(x) === r.point);
  if (p && settingsOf(p) !== r.settings) throw new Error(`${log} has "${r.settings}" for ${r.point}: use another --log`);
  if (p && sums.get(p) !== r.state) throw new Error(`${log} began from ${r.state ? `the saved machine ${r.state}` : 'a saved machine it does not name'}, and ${p} is ${sums.get(p)} now: use another --log`);
}
if (!v.alone && availableParallelism() < 4) throw new Error('pairs need 4 processors: use --alone');
console.error(`seed ${seed}, ${v.alone ? names.length : 2 * (names.length - 1)} runs a round, log ${log}${runs.length ? `, goes on after ${runs.length} runs` : ''}`);

/** One run; `pair` names the build beside the base. CHROME_ARGS is read when the browser starts, before the first await. */
async function runOne(point: string, round: number, name: string, pair?: string): Promise<Run & { load: number; time: string; args: readonly string[] }> {
  const isBase = BASES.some((b) => b === name);
  const boot = point === 'boot';
  const state = sums.get(point);
  process.env.CHROME_ARGS = isBase ? flags.base : flags.others;
  const c = await measure({
    build: dirOf.get(name)!, disk: v.disk, state: stateOf(point), warm: Number(v.warm ?? (boot ? 0 : 4)), span: Number(v.span ?? (boot ? 30 : 20)),
    limitMs: 900_000, args: isBase ? [] : extra,
  });
  return {
    series, machine, settings: settingsOf(point), point: pointName(point), round, name, ...(pair !== undefined && { pair }), build: ids.get(name)!, ...(state !== undefined && { state }),
    values: Object.fromEntries(Object.entries(METRICS).map(([k, m]) => [k, Number(m.of(c).toPrecision(6))])),
    load: c.load, time: new Date().toISOString(), args: c.args,
  };
}

let made = 0;
for (let round = 0; round < rounds; round++) {
  for (const point of points) {
    for (const name of order(v.alone ? names : names.slice(1), seed, round)) {
      if (runs.some((r) => r.point === pointName(point) && r.round === round && r.name === name)) continue;
      // The one that starts first changes too.
      const both = v.alone ? [name] : order([BASES[0], name], seed + 1, round);
      const got = await Promise.all(both.map((n) => runOne(point, round, n, v.alone ? undefined : name)));
      // Both or none, so that a series never goes on with half a pair.
      appendFileSync(log, got.map((r) => `${JSON.stringify(r)}\n`).join(''));
      runs.push(...got);
      made += got.length;
      console.error(`round ${round + 1} ${pointName(point)} ${got.map((r) => `${r.name} ${r.values['thread CPU']!.toFixed(3)}`).join(', ')} s CPU per virtual s, load ${got[0]!.load.toFixed(1)}`);
    }
  }
}
const wanted = runs.filter((r) => points.some((p) => pointName(p) === r.point));
print(wanted);
if (v.out && made > 0) {
  const revisions = process.env.REV_B?.split(',') ?? others;
  for (const point of points.map(pointName)) {
    for (const [metric, { unit }] of Object.entries(METRICS)) {
      for (const [i, build] of [base, ...others].entries()) {
        const samples = wanted.filter((r) => r.point === point && (i ? r.name === build : BASES.some((b) => b === r.name))).map((r) => r.values[metric]!);
        appendFileSync(v.out, `${JSON.stringify({
          bench: `${point} in ${process.env.BROWSER ?? 'chromium'}`, area: v.area, unit, n: 1, label: 'M', reason: '', role: i ? 'candidate' : 'baseline',
          revision: (i ? revisions[i - 1] : process.env.REV_A) ?? build, metric, value: Number(median(samples).toPrecision(5)), samples,
          machine, load: Number((loadavg()[0] ?? 0).toFixed(1)), date: new Date().toISOString().slice(0, 10), source: 'browser',
        })}\n`);
      }
    }
  }
}
process.exit(0);
