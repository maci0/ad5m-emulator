// Thermal panel: nozzle, bed and chamber temperatures with heater duty, fans.
// Readable for colour-blind users: uses line dash patterns and text labels.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend, TwinSnapshot } from '../twin/backend';
import { Ad5mFault } from '../twin/layout.gen';
import { facts, machineTime, make, section } from './dom';
import type { Panel } from './panel';
import { isHostVisible } from './visibility';

/** Machine time that the chart shows, and the least between two points of it, s. */
const SPAN = 60;
const GRAIN = 0.2;
/** Without a report for this long, the curves start again, s: the visitor moved in the recording. */
const GAP = 20;
const STEP_MS = 200;
/** Upper ends of the scale, °C, and the lines drawn in it. */
const SCALES = [[60, 20], [120, 40], [240, 80], [330, 100], [600, 200]] as const;
const [W, H] = [240, 100];

const NS = 'http://www.w3.org/2000/svg';

function line(stroke: string, dash: string): SVGPolylineElement {
  const e = document.createElementNS(NS, 'polyline');
  e.setAttribute('fill', 'none');
  e.setAttribute('stroke', stroke);
  e.setAttribute('stroke-width', '1.6');
  e.setAttribute('vector-effect', 'non-scaling-stroke');
  if (dash) e.setAttribute('stroke-dasharray', dash);
  return e;
}

/** The smallest scale that holds the value with some room above it. */
export const scaleFor = (top: number): readonly [number, number] => SCALES.find(([end]) => top <= end * 0.95) ?? SCALES.at(-1)!;

/** `pcb` is an output for a fan on the main board; no photo of the Pro shows one there. */
const FAN_NAMES = [['part', 'part'], ['heatbreak', 'heat sink'], ['chamber', 'chamber'], ['internal', 'internal'], ['external', 'external'], ['pcb', 'board output']] as const;

/** The fans that are switched on, fans of the same speed together. */
export function fanLine({ fan, faults }: Pick<TwinSnapshot, 'fan' | 'faults'>): string {
  const held = (faults & Ad5mFault.AD5M_FAULT_FAN_HEATBREAK_DEAD) !== 0;
  const at = new Map<number, string[]>();
  for (const [key, name] of FAN_NAMES) {
    const percent = key === 'heatbreak' && held ? 0 : Math.round(fan[key] * 100);
    if (percent > 0) at.set(percent, [...(at.get(percent) ?? []), name]);
  }
  if (at.size === 0) return 'Stopped';
  const text = [...at].sort(([a], [b]) => b - a).map(([percent, names]) => `${names.join(', ')} ${percent} %`).join('; ');
  return text[0]!.toUpperCase() + text.slice(1);
}

export const thermalPanel: Panel = {
  id: 'thermal',
  title: 'Thermal',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = section('Thermal temperatures and heater duty', 'Thermal');
    const kinds = [['Nozzle', 'var(--hot)', ''], ['Bed', 'var(--warn)', '6 3'], ['Chamber', 'var(--cold)', '2 3']] as const;
    const named = kinds.map(([name, stroke, dash]) => {
      const sample = document.createElementNS(NS, 'svg');
      sample.classList.add('inst-sample');
      sample.setAttribute('aria-hidden', 'true');
      const l = line(stroke, dash);
      l.setAttribute('points', '0,3 16,3');
      sample.append(l);
      return [sample, name];
    });
    const { root: numbers, values } = facts(...named, ['Power']);

    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    const grid = document.createElementNS(NS, 'g');
    grid.setAttribute('stroke', 'var(--line)');
    const lines = kinds.map(([, stroke, dash]) => line(stroke, dash));
    svg.append(grid, ...lines);
    const chart = make('div', 'inst-chart', svg, make('div', 'inst-axis', ...[`${SPAN} s ago`, `${SPAN / 2} s`, 'now'].map((t) => make('div', '', t))));
    const { root: air, values: [fans] } = facts(['Fans']);
    air.classList.add('inst-fans');
    root.append(numbers, air, chart);
    host.append(root);

    /** Machine time and the three temperatures. */
    const history: [t: number, ...temps: number[]][] = [];
    let scale: readonly [number, number] | null = null;
    const y = (t: number, end: number) => H - (Math.max(0, Math.min(end, t)) / end) * H;
    const draw = () => {
      const [end, step] = scaleFor(Math.max(...history.map((p) => Math.max(...p.slice(1)))));
      if (scale?.[0] !== end) {
        scale = [end, step];
        svg.setAttribute('aria-label', `Temperatures of the last ${SPAN} s of the printer's clock, 0 to ${end} °C`);
        grid.replaceChildren();
        for (const tag of chart.querySelectorAll('span')) tag.remove();
        for (let c = step; c < end; c += step) {
          const l = document.createElementNS(NS, 'line');
          for (const [k, v] of Object.entries({ x1: 0, x2: W, y1: y(c, end), y2: y(c, end) })) l.setAttribute(k, String(v));
          l.setAttribute('vector-effect', 'non-scaling-stroke');
          grid.append(l);
          const tag = make('span', '', `${c} °C`);
          tag.style.top = `${(y(c, end) / H) * 100}%`;
          chart.append(tag);
        }
      }
      const now = history.at(-1)![0];
      lines.forEach((l, i) => {
        l.setAttribute('points', history.map((p) => `${(W + ((p[0] - now) / SPAN) * W).toFixed(1)},${y(p[i + 1]!, end).toFixed(1)}`).join(' '));
      });
    };

    const update = () => {
      if (!isHostVisible(host)) return;
      const snap = twin.snapshot();
      if (!snap) return;
      const now = [snap.temp.hotend, snap.temp.bed, snap.temp.chamber];
      const duty = [snap.duty.hotend, snap.duty.bed];
      now.forEach((t, i) => {
        const d = duty[i];
        values[i]!.replaceChildren(`${t.toFixed(1)} °C`, make('small', '', d === undefined ? '' : `heater ${(d * 100).toFixed(0)} %`));
      });
      const at = machineTime(twin) ?? 0;
      const last = history.at(-1)?.[0] ?? -Infinity;
      if (at < last || at - last > GAP) history.length = 0;
      if (history.length === 0 || at - last >= GRAIN) history.push([at, ...now]);
      while (history[0]![0] < at - SPAN - GRAIN) history.shift();
      const running = fanLine(snap);
      if (fans!.textContent !== running) fans!.textContent = running;
      values[3]!.textContent = `${snap.powerW.toFixed(0)} W`;
      draw();
    };
    update();
    const timer = setInterval(update, STEP_MS);

    return () => {
      clearInterval(timer);
      root.remove();
    };
  },
};
