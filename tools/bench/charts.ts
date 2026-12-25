#!/usr/bin/env bun
// Draws the saved measurements: one HTML file with a chart and its table for
// each benchmark and metric. It needs no network and no script to be read.
//
// Usage: bun tools/bench/charts.ts [--in DIR] [--out FILE]
//   DIR has *.jsonl, default docs/perf/results; FILE is build/perf/charts.html
//
// One JSON object a line:
//   bench, area, unit, metric, revision, machine   text
//   n         size of the input, 1 to 1e11
//   label     M: measured. P: projected, `reason` names the model. N/A: no
//             value, `reason` says why
//   role      baseline or candidate
//   value     number, null for N/A; inside the range of `samples` for M
//   samples   numbers behind `value`, may be left out for P and N/A
//   load      of the host, null if unknown
//   date      YYYY-MM-DD
//   source    native, browser, emulated or synthetic
// A benchmark that only has n = 1 is no sweep: it is drawn as one row a series.
// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const LABELS = ['M', 'P', 'N/A'] as const;
const ROLES = ['baseline', 'candidate'] as const;
const SOURCES = ['native', 'browser', 'emulated', 'synthetic'] as const;
const MAX_N = 1e11;
const DECADES = 11;

export interface Result {
  bench: string;
  area: string;
  unit: string;
  n: number;
  label: (typeof LABELS)[number];
  reason: string;
  role: (typeof ROLES)[number];
  revision: string;
  metric: string;
  value: number | null;
  samples: number[];
  machine: string;
  load: number | null;
  date: string;
  source: (typeof SOURCES)[number];
}

const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

function parseLine(line: string): Result {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (e) {
    throw new Error(`no JSON: ${(e as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('no JSON object');
  const r = raw as Record<string, unknown>;
  const text = (key: string, empty = false): string => {
    const x = r[key];
    if (typeof x !== 'string' || (!empty && x.trim() === '')) throw new Error(`"${key}" is ${x === undefined ? 'missing' : 'no text or empty'}`);
    return x;
  };
  const one = <T extends string>(key: string, of: readonly T[]): T => {
    const x = of.find((o) => o === r[key]);
    if (x === undefined) throw new Error(`"${key}" is ${JSON.stringify(r[key])}, not ${of.join(', ')}`);
    return x;
  };
  const label = one('label', LABELS);
  const { n, value = null, samples = [], load = null } = r;
  if (!isNumber(n) || n < 1 || n > MAX_N) throw new Error(`"n" is ${JSON.stringify(n)}, not a number from 1 to 1e11`);
  if (!Array.isArray(samples) || !samples.every(isNumber)) throw new Error('"samples" is no list of numbers');
  if (load !== null && (!isNumber(load) || load < 0)) throw new Error('"load" is no number of 0 or more');
  const reason = r['reason'] === undefined && label === 'M' ? '' : text('reason', label === 'M');
  if (label === 'N/A') {
    if (value !== null || samples.length > 0) throw new Error('N/A with a value or samples');
  } else if (!isNumber(value)) throw new Error(`"value" is ${JSON.stringify(value)}, not a number`);
  if (label === 'M') {
    if (samples.length === 0) throw new Error('M without samples');
    if ((value as number) < Math.min(...samples) || (value as number) > Math.max(...samples)) throw new Error('"value" is outside of its samples');
  }
  const date = text('date');
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || Number.isNaN(Date.parse(date))) throw new Error(`"date" is ${date}, not YYYY-MM-DD`);
  return {
    bench: text('bench'), area: text('area'), unit: text('unit'), metric: text('metric'), revision: text('revision'), machine: text('machine'),
    n, label, reason, role: one('role', ROLES), value: value as number | null, samples, load, date, source: one('source', SOURCES),
  };
}

const chartKey = (r: Result): string => JSON.stringify([r.area, r.bench, r.metric, r.unit, r.source]);
const seriesKey = (r: Result): string => JSON.stringify([r.role, r.revision, r.machine]);

/** All files, checked. Throws with every bad record as FILE:LINE. */
export function parseResults(files: readonly { name: string; text: string }[]): Result[] {
  const bad: string[] = [];
  const all: Result[] = [];
  const seen = new Map<string, string>();
  for (const { name, text } of files) {
    for (const [i, line] of text.split('\n').entries()) {
      if (line.trim() === '') continue;
      const at = `${name}:${i + 1}`;
      try {
        const r = parseLine(line);
        const key = `${chartKey(r)}${seriesKey(r)}${r.n}`;
        const before = seen.get(key);
        if (before) throw new Error(`the same bench, metric, revision, machine and n as ${before}`);
        seen.set(key, at);
        all.push(r);
      } catch (e) {
        bad.push(`${at}: ${(e as Error).message}`);
      }
    }
  }
  if (bad.length > 0) throw new Error(bad.join('\n'));
  return all;
}

const escapeXml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const number = (x: number): string => (x !== 0 && (Math.abs(x) >= 1e6 || Math.abs(x) < 1e-3) ? x.toExponential(2) : String(Number(x.toPrecision(4))));
const size = (n: number): string => (Number.isInteger(Math.log10(n)) && n >= 1e4 ? `10^${Math.log10(n)}` : String(n));

function group<T, K>(list: readonly T[], key: (one: T) => K): Map<K, T[]> {
  const by = new Map<K, T[]>();
  for (const one of list) {
    const k = key(one);
    const have = by.get(k);
    if (have) have.push(one);
    else by.set(k, [one]);
  }
  return by;
}

interface Series { name: string; color: number; rows: Result[] }

const W = 760;
const LEFT = 78;
const RIGHT = 16;
/** Colours that can be told apart; more series are only in the table. */
const COLORS = 8;

function seriesOf(rows: readonly Result[]): Series[] {
  const by = group(rows, seriesKey);
  const machines = new Set(rows.map((r) => r.machine)).size;
  return [...by.values()]
    .sort((a, b) => ROLES.indexOf(a[0]!.role) - ROLES.indexOf(b[0]!.role))
    .map((list, i) => {
      const { role, revision, machine } = list[0]!;
      return { name: `${role} ${revision}${machines > 1 ? `, ${machine}` : ''}`, color: i + 1, rows: [...list].sort((a, b) => a.n - b.n) };
    });
}

const range = (r: Result): [number, number] => (r.samples.length > 0 ? [Math.min(...r.samples), Math.max(...r.samples)] : [r.value ?? 0, r.value ?? 0]);
const about = (s: Series, r: Result): string => {
  const [lo, hi] = range(r);
  return `${s.name}, n = ${size(r.n)}: ${r.value === null ? `N/A, ${r.reason}` : `${number(r.value)} ${r.unit}, ${r.label === 'P' ? `projected, ${r.reason}` : `median of ${r.samples.length}, ${number(lo)} to ${number(hi)}`}`}`;
};

interface Axis { to: (v: number) => number; ticks: number[] }

/** Logarithmic if all values are above 0. */
function axis(values: readonly number[], from: number, to: number): Axis {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  if (lo > 0) {
    const a = Math.floor(Math.log10(lo) + 1e-9);
    const b = Math.max(a + 1, Math.ceil(Math.log10(hi) - 1e-9));
    const step = Math.ceil((b - a) / 8);
    return {
      to: (v) => from + (Math.log10(v) - a) / (b - a) * (to - from),
      ticks: Array.from({ length: Math.floor((b - a) / step) + 1 }, (_, i) => 10 ** (a + i * step)),
    };
  }
  const span = hi - Math.min(0, lo) || 1;
  const step = [1, 2, 5, 10].map((m) => m * 10 ** Math.floor(Math.log10(span / 5))).find((s) => span / s <= 6)!;
  const a = Math.floor(lo / step);
  const b = Math.max(a + 1, Math.ceil(hi / step));
  return {
    to: (v) => from + (v / step - a) / (b - a) * (to - from),
    ticks: Array.from({ length: b - a + 1 }, (_, i) => (a + i) * step),
  };
}

function sweep(series: readonly Series[], title: string, unit: string): string {
  const H = 340;
  const [top, bottom] = [12, H - 46];
  const x = (n: number) => LEFT + Math.log10(n) / DECADES * (W - LEFT - RIGHT);
  const values = series.flatMap((s) => s.rows.filter((r) => r.value !== null).flatMap((r) => [r.value!, ...range(r)]));
  const y = axis(values.length > 0 ? values : [1, 10], bottom, top);
  const out = [`<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeXml(title)}">`];
  for (const t of y.ticks) out.push(`<path class="grid" d="M${LEFT} ${y.to(t).toFixed(1)}H${W - RIGHT}"/><text class="end" x="${LEFT - 8}" y="${(y.to(t) + 4).toFixed(1)}">${number(t)}</text>`);
  for (let d = 0; d <= DECADES; d++) out.push(`<path class="grid" d="M${x(10 ** d).toFixed(1)} ${top}V${bottom}"/><text class="middle" x="${x(10 ** d).toFixed(1)}" y="${bottom + 18}">10<tspan dy="-5" font-size="9">${d}</tspan></text>`);
  out.push(`<text class="middle" x="${(LEFT + W - RIGHT) / 2}" y="${H - 8}">n</text><text class="middle" transform="translate(12 ${(top + bottom) / 2}) rotate(-90)">${escapeXml(unit)}</text>`);
  for (const s of series) {
    const at = (r: Result) => `${x(r.n).toFixed(1)} ${y.to(r.value!).toFixed(1)}`;
    out.push(`<g class="s${s.color}">`);
    for (const [i, r] of s.rows.entries()) {
      const next = s.rows[i + 1];
      // A row without a value ends the line, and so does a missing power of ten.
      if (next && r.value !== null && next.value !== null && next.n <= r.n * 10.001) {
        out.push(`<path class="line${r.label === 'P' || next.label === 'P' ? ' projected' : ''}" d="M${at(r)}L${at(next)}"/>`);
      }
    }
    for (const r of s.rows) {
      const tip = `<title>${escapeXml(about(s, r))}</title>`;
      const px = x(r.n);
      if (r.value === null) {
        out.push(`<path class="none" d="M${(px - 4).toFixed(1)} ${bottom - 4 - 10 * s.color}l8 8m0 -8l-8 8">${tip}</path>`);
        continue;
      }
      const [lo, hi] = range(r);
      if (hi > lo) out.push(`<path class="range" d="M${px.toFixed(1)} ${y.to(lo).toFixed(1)}V${y.to(hi).toFixed(1)}"/>`);
      out.push(`<circle class="${r.label === 'P' ? 'hollow' : 'dot'}" cx="${px.toFixed(1)}" cy="${y.to(r.value).toFixed(1)}" r="4">${tip}</circle>`);
    }
    out.push('</g>');
  }
  return `${out.join('')}</svg>`;
}

/** One row a series: all samples, and a line at the value. It starts at 0, so lengths can be compared. */
function rows(series: readonly Series[], title: string, unit: string): string {
  const H = 46 + series.length * 34;
  const bottom = H - 40;
  const values = series.flatMap((s) => s.rows.flatMap((r) => (r.value === null ? [] : [r.value, ...r.samples])));
  const x = axis([0, ...(values.length > 0 ? values : [1])], LEFT, W - RIGHT);
  const out = [`<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeXml(title)}">`];
  for (const t of x.ticks) out.push(`<path class="grid" d="M${x.to(t).toFixed(1)} 4V${bottom}"/><text class="middle" x="${x.to(t).toFixed(1)}" y="${bottom + 16}">${number(t)}</text>`);
  out.push(`<text class="middle" x="${(LEFT + W - RIGHT) / 2}" y="${H - 6}">${escapeXml(unit)}</text>`);
  for (const [i, s] of series.entries()) {
    const r = s.rows[0]!;
    const y = 21 + i * 34;
    out.push(`<g class="s${s.color}"><text class="end" x="${LEFT - 8}" y="${y + 4}">${r.role}</text><title>${escapeXml(about(s, r))}</title>`);
    if (r.value === null) out.push(`<text x="${LEFT + 8}" y="${y + 4}">N/A</text>`);
    else {
      const v = x.to(r.value).toFixed(1);
      for (const p of r.samples) out.push(`<circle class="sample" cx="${x.to(p).toFixed(1)}" cy="${y}" r="4"/>`);
      out.push(`<path class="line${r.label === 'P' ? ' projected' : ''}" d="M${v} ${y - 11}V${y + 11}"/>`);
    }
    out.push('</g>');
  }
  return `${out.join('')}</svg>`;
}

function table(series: readonly Series[]): string {
  const head = ['Series', 'n', 'Label', 'Value', 'Against baseline', 'Samples', 'Lowest', 'Highest', 'Machine', 'Load', 'Date', 'Reason or model'];
  const base = series.flatMap((s) => s.rows).filter((r) => r.role === 'baseline' && r.value !== null);
  const body = series.flatMap((s) => s.rows.map((r) => {
    const [lo, hi] = range(r);
    const same = r.role === 'candidate' && r.value !== null ? base.filter((b) => b.n === r.n && b.machine === r.machine) : [];
    // Two baselines leave open which one is meant.
    const change = same.length === 1 && same[0]!.value! !== 0 ? (r.value! / same[0]!.value! - 1) * 100 : null;
    const spread = r.samples.length > 0 ? [number(lo), number(hi)] : ['', ''];
    return [s.name, size(r.n), r.label, r.value === null ? '' : number(r.value), change === null ? '' : `${change > 0 ? '+' : ''}${change.toFixed(1)} %`,
      r.samples.length > 0 ? String(r.samples.length) : '', ...spread, r.machine, r.load === null ? '' : String(r.load), r.date, r.reason];
  }));
  return `<div class="scroll"><table><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr>${body.map((c) => `<tr>${c.map((t) => `<td>${escapeXml(t)}</td>`).join('')}</tr>`).join('\n')}</table></div>`;
}

const LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
const DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const vars = (colors: readonly string[]): string => colors.map((c, i) => `--s${i + 1}:${c}`).join(';');
const STYLE = `:root{color-scheme:light dark;--page:#fff;--ink:#191919;--soft:#666;--grid:#e4e4e4;${vars(LIGHT)}}
@media(prefers-color-scheme:dark){:root{--page:#191919;--ink:#efefef;--soft:#9c9c9c;--grid:#333;${vars(DARK)}}}
body{margin:24px auto;max-width:960px;padding:0 16px;background:var(--page);color:var(--ink);font:15px/1.5 system-ui,sans-serif}
section{margin:0 0 48px}h2{margin:48px 0 8px}h3{margin:0 0 4px;font-size:17px}p{margin:4px 0;color:var(--soft)}a{color:inherit}
svg{display:block;width:100%;max-width:${W}px;height:auto}svg text{fill:var(--soft);font-size:12px}.end{text-anchor:end}.middle{text-anchor:middle}
.grid{stroke:var(--grid)}.line{stroke:var(--c);stroke-width:2;fill:none}.projected{stroke-dasharray:6 5}.range{stroke:var(--c);opacity:.55}
.dot{fill:var(--c);stroke:var(--page);stroke-width:1.5}.hollow{fill:var(--page);stroke:var(--c);stroke-width:2}.sample{fill:var(--c);opacity:.45}.none{stroke:var(--c);stroke-width:2;fill:none}
${LIGHT.map((_, i) => `.s${i + 1}{--c:var(--s${i + 1})}`).join('')}
.legend{display:flex;flex-wrap:wrap;gap:4px 20px;list-style:none;padding:0;margin:6px 0}.legend i{display:inline-block;width:12px;height:12px;border-radius:3px;background:var(--c);margin-right:6px}
.scroll{overflow-x:auto}table{border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}td,th{padding:3px 10px 3px 0;text-align:left;border-bottom:1px solid var(--grid);white-space:nowrap}td:last-child{white-space:normal;min-width:180px}`;

function chart(list: readonly Result[]): string {
  const { bench, metric, unit, source } = list[0]!;
  const all = seriesOf(list);
  const drawn = all.slice(0, COLORS);
  const isSweep = list.some((r) => r.n !== 1);
  const title = `${bench}, ${metric}, ${unit}`;
  const loads = list.flatMap((r) => (r.load === null ? [] : [r.load]));
  const counts = list.filter((r) => r.label === 'M').map((r) => r.samples.length);
  const span = (x: number[]) => (Math.min(...x) === Math.max(...x) ? `${x[0]}` : `${Math.min(...x)} to ${Math.max(...x)}`);
  const facts = [`Source: ${source}`, `machine: ${[...new Set(list.map((r) => r.machine))].join(', ')}`,
    ...(loads.length > 0 ? [`load ${span(loads)}`] : []), ...(counts.length > 0 ? [`samples per value: ${span(counts)}`] : [])];
  const missing = isSweep ? drawn.flatMap((s) => [...group(s.rows.filter((r) => r.label === 'N/A'), (r) => r.reason)]
    .map(([reason, none]) => `${s.name}, n = ${none.map((r) => size(r.n)).join(', ')}: ${reason}`)) : [];
  return `<section><h3>${escapeXml(`${bench}: ${metric}`)}</h3><p>${escapeXml(facts.join(', '))}</p>
<ul class="legend">${drawn.map((s) => `<li class="s${s.color}"><i></i>${escapeXml(s.name)}</li>`).join('')}</ul>
${isSweep ? sweep(drawn, title, unit) : rows(drawn, title, unit)}
${all.length > drawn.length ? `<p>${all.length - drawn.length} more series are only in the table.</p>` : ''}${missing.map((m) => `<p>No value (x): ${escapeXml(m)}</p>`).join('')}
<details><summary>Table</summary>${table(all)}</details></section>`;
}

/** The whole page. The same results give the same bytes. */
export function chartsHtml(results: readonly Result[]): string {
  const areas = [...group(results, (r) => r.area)].sort(([a], [b]) => (a < b ? -1 : 1));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Measurements</title><style>${STYLE}</style></head><body>
<h1>Measurements</h1>
<p>Solid line and full dot: measured, with the lowest and highest sample. Dashed line and hollow dot: projected. A cross and a gap: no value, with the reason below. Point at a dot for its numbers.</p>
${areas.map(([area, list]) => `<h2>${escapeXml(area)}</h2>\n${[...group(list, chartKey).values()].map(chart).join('\n')}`).join('\n')}
</body></html>
`;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '../..');
  const { values: v } = parseArgs({ options: { in: { type: 'string', default: join(root, 'docs/perf/results') }, out: { type: 'string', default: join(root, 'build/perf/charts.html') } } });
  try {
    const names = readdirSync(v.in).filter((f) => f.endsWith('.jsonl')).sort();
    const results = parseResults(names.map((f) => ({ name: join(v.in, f), text: readFileSync(join(v.in, f), 'utf8') })));
    if (results.length === 0) throw new Error(`no results in ${v.in}`);
    mkdirSync(dirname(v.out), { recursive: true });
    writeFileSync(v.out, chartsHtml(results));
    console.log(`${v.out}: ${results.length} results from ${names.map((n) => basename(n)).join(', ')}`);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
