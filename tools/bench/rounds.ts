// Statistics of a series of rounds, for wasm/test/ab.ts. In pairs: each build
// runs at the same time as the base, and so does the base again. Alone: every
// build runs once a round by itself, in random order, the base under two names.
// SPDX-License-Identifier: GPL-2.0-or-later

export const BASES = ['base', 'base again'] as const;

/** One run. `settings` is what has to be equal for runs to be compared, `build` tells two builds of one name apart. */
export interface Run {
  series: string;
  machine: string;
  settings: string;
  point: string;
  round: number;
  name: string;
  /** In pairs: the build that ran at the same time as the base, in both runs of the pair. */
  pair?: string;
  build: string;
  /** Sum of the saved machine it began from; none from power on and in logs before 25 December 2026. */
  state?: string;
  values: Record<string, number>;
}

/** Random numbers from 0 to below 1, the same ones for the same seed. */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The order of `names` in a round. It depends on the seed and the round only, so a series can go on later. */
export function order(names: readonly string[], seed: number, round: number): string[] {
  const next = random(Math.imul(seed, 1_000_003) + round);
  const out = [...names];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function median(x: readonly number[]): number {
  if (x.length === 0) throw new Error('no values');
  const s = [...x].sort((a, b) => a - b);
  return (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2;
}

/** Runs of a file that ab.ts wrote, one JSON object a line. */
export function parseRuns(text: string, file: string): Run[] {
  return text.split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    try {
      const r = JSON.parse(line) as Partial<Run>;
      const texts = [r.series, r.machine, r.settings, r.point, r.name, r.build];
      if (texts.some((t) => typeof t !== 'string' || t === '') || !Number.isInteger(r.round)) throw new Error('a field is missing');
      const values = Object.values(r.values ?? {});
      if (values.length === 0 || values.some((v) => !(typeof v === 'number' && v > 0))) throw new Error('values have to be above 0');
      return [r as Run];
    } catch (e) {
      throw new Error(`${file}:${i + 1}: ${e instanceof Error ? e.message : 'not a run'}`);
    }
  });
}

export interface Change {
  name: string;
  /** Median of the changes of the rounds, 0.01 for 1 % more, and the 95 % interval of that median. */
  both: { change: number; low: number; high: number };
  againstFirst: number;
  againstSecond: number;
}
/** `againstFirst` and `againstSecond` are the same in pairs, where a build has one base. */
export interface Result { rounds: number; skipped: number; bases: Change['both']; changes: Change[] }

const partner = (name: string) => `base beside ${name}`;

/**
 * Compares the builds of the runs of ONE point by `metric`. Only ratios inside a
 * pair or a round are used, so series of machines of different speed can be joined. A
 * round in which a build is missing is left out and counted. The interval
 * comes from 10,000 resamples of the rounds, taken in each series by itself.
 */
export function compare(runs: readonly Run[], metric: string): Result {
  if (new Set(runs.map((r) => r.point)).size > 1) throw new Error('runs of several points');
  if (new Set(runs.map((r) => r.settings)).size > 1) throw new Error(`different settings: ${[...new Set(runs.map((r) => r.settings))].join(' | ')}`);
  // Each computer makes its own saved machines, so their sums differ between machines only.
  const states = new Map<string, string>();
  for (const r of runs) {
    if ((r.state === undefined) !== (runs[0]!.state === undefined)) throw new Error('only some runs name their saved machine: an old series cannot be joined with a new one');
    if (r.state !== undefined && (states.get(r.machine) ?? r.state) !== r.state) throw new Error(`runs of ${r.machine} began from different saved machines`);
    if (r.state !== undefined) states.set(r.machine, r.state);
  }
  const builds = new Map<string, string>();
  for (const r of runs) {
    const name = r.name === BASES[1] ? BASES[0] : r.name;
    if ((builds.get(name) ?? r.build) !== r.build) throw new Error(`${name} is not the same build in all runs`);
    builds.set(name, r.build);
  }
  const names = [...new Set(runs.map((r) => r.name))];
  for (const b of BASES) if (!names.includes(b)) throw new Error(`no runs of ${b}`);
  const rounds = new Map<string, Map<string, number>>();
  for (const r of runs) {
    const key = `${r.series}\n${r.machine}\n${r.round}`;
    const one = rounds.get(key) ?? new Map<string, number>();
    const value = r.values[metric];
    if (value === undefined) throw new Error(`no ${metric} in a run of ${r.name}`);
    const as = r.pair !== undefined && r.name === BASES[0] ? partner(r.pair) : r.name;
    if (one.has(as)) throw new Error(`${r.name} is there twice in round ${r.round} of ${r.series}`);
    one.set(as, Math.log(value));
    rounds.set(key, one);
  }
  const paired = runs.some((r) => r.pair !== undefined);
  const needed = paired ? names.filter((n) => n !== BASES[0]).flatMap((n) => [n, partner(n)]) : names;
  const full = [...rounds].filter(([, one]) => needed.every((n) => one.has(n)));
  if (full.length === 0) throw new Error('no full round');
  const strata = new Map<string, Map<string, number>[]>();
  for (const [key, one] of full) {
    const series = key.slice(0, key.lastIndexOf('\n'));
    strata.set(series, [...(strata.get(series) ?? []), one]);
  }
  const all = [...strata.values()];

  const estimate = (of: (one: Map<string, number>) => number): Change['both'] => {
    const values = all.map((s) => s.map(of));
    const next = random(1);
    const samples = Array.from({ length: 10_000 }, () => median(values.flatMap((s) => s.map(() => s[Math.floor(next() * s.length)]!)))).sort((a, b) => a - b);
    return { change: Math.expm1(median(values.flat())), low: Math.expm1(samples[250]!), high: Math.expm1(samples[9749]!) };
  };
  const at = (one: Map<string, number>, name: string) => one.get(name)!;
  const [first, second] = BASES;
  /** The two bases that a build is compared with. */
  const bases = (name: string) => (paired ? [partner(name), partner(name)] as const : BASES);
  return {
    rounds: full.length,
    skipped: rounds.size - full.length,
    bases: estimate((o) => at(o, second) - at(o, bases(second)[0])),
    changes: names.filter((n) => n !== first && n !== second).map((name) => {
      const [x, y] = bases(name);
      return {
        name,
        both: estimate((o) => at(o, name) - (at(o, x) + at(o, y)) / 2),
        againstFirst: estimate((o) => at(o, name) - at(o, x)).change,
        againstSecond: estimate((o) => at(o, name) - at(o, y)).change,
      };
    }),
  };
}

/** Fewer rounds are for sorting out only. */
export const LEAST = 12;

/** The rule for one machine: enough rounds, the interval leaves out 0, and the change is larger than that of the base against itself. */
export const holds = (c: Change, r: Result): boolean =>
  r.rounds >= LEAST && c.both.low * c.both.high > 0 && Math.abs(c.both.change) > Math.abs(r.bases.change);
