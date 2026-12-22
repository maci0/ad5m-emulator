// Thermal panel: hotend, bed and chamber temperatures with heater duty bars.
// Readable for colour-blind users: uses line dash patterns and text labels.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend } from '../twin/backend';
import type { Panel } from './panel';
import { isHostVisible } from './visibility';

const HISTORY_LEN = 120;

export const thermalPanel: Panel = {
  id: 'thermal',
  title: 'Thermal',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = document.createElement('section');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Thermal temperatures and heater duty');
    root.style.cssText =
      'display:flex;flex-direction:column;gap:6px;background:var(--surface);color:var(--text);' +
      'border:1px solid var(--line);border-radius:var(--radius);padding:10px;font-family:var(--font-mono);font-size:11px;';

    const title = document.createElement('strong');
    title.style.cssText = 'font-family:var(--font-ui);font-size:13px;';
    title.textContent = 'Thermal';

    const readouts = document.createElement('div');
    readouts.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:6px;';
    const mkStat = (lbl: string) => {
      const box = document.createElement('div');
      box.style.cssText = 'background:var(--surface-2);border:1px solid var(--line);border-radius:3px;padding:4px 6px;';
      const k = document.createElement('div');
      k.style.cssText = 'font-size:10px;color:var(--muted);';
      k.textContent = lbl;
      const v = document.createElement('div');
      v.style.fontSize = '13px';
      v.textContent = '--';
      box.append(k, v);
      readouts.appendChild(box);
      return v;
    };
    const vHot = mkStat('Hotend (solid)');
    const vBed = mkStat('Bed (dashed)');
    const vChm = mkStat('Chamber (dotted)');

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 240 80');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Temperature history chart, 0 to 300 C');
    svg.style.cssText = 'width:100%;height:88px;background:var(--surface-2);border:1px solid var(--line);border-radius:3px;';

    // Grid lines at 100, 200 and 300 C, on the scale of toPoints().
    const chart = document.createElement('div');
    chart.style.cssText = 'position:relative;';
    chart.appendChild(svg);
    for (const c of [100, 200, 300]) {
      const y = 76 - (c / 300) * 72;
      const grid = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      for (const [k, v] of Object.entries({ x1: 0, x2: 240, y1: y, y2: y })) grid.setAttribute(k, String(v));
      grid.setAttribute('stroke', 'var(--line)');
      grid.setAttribute('vector-effect', 'non-scaling-stroke');
      svg.appendChild(grid);
      const tag = document.createElement('span');
      tag.textContent = `${c} C`;
      tag.style.cssText = `position:absolute;right:4px;top:${(y / 80) * 100}%;font-size:9px;color:var(--muted);`;
      chart.appendChild(tag);
    }

    const mkLine = (stroke: string, dash: string) => {
      const pl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      pl.setAttribute('fill', 'none');
      pl.setAttribute('stroke', stroke);
      pl.setAttribute('stroke-width', '1.8');
      pl.setAttribute('vector-effect', 'non-scaling-stroke');
      if (dash) pl.setAttribute('stroke-dasharray', dash);
      svg.appendChild(pl);
      return pl;
    };
    const lHot = mkLine('var(--hot)', '');
    const lBed = mkLine('var(--warn)', '6 3');
    const lChm = mkLine('var(--cold)', '2 3');

    const dutyRow = document.createElement('div');
    dutyRow.style.cssText = 'font-size:10px;color:var(--muted);display:flex;justify-content:space-between;';

    root.append(title, readouts, chart, dutyRow);
    host.appendChild(root);

    const hHot: number[] = [];
    const hBed: number[] = [];
    const hChm: number[] = [];

    const toPoints = (arr: number[]) =>
      arr
        .map((t, i) => {
          const x = (i / (HISTORY_LEN - 1)) * 240;
          const y = 76 - (Math.max(0, Math.min(300, t)) / 300) * 72;
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ');

    const timer = setInterval(() => {
      if (!isHostVisible(host)) return;
      const snap = twin.snapshot();
      if (!snap) return;
      vHot.textContent = `${snap.temp.hotend.toFixed(1)} C`;
      vBed.textContent = `${snap.temp.bed.toFixed(1)} C`;
      vChm.textContent = `${snap.temp.chamber.toFixed(1)} C`;
      dutyRow.textContent =
        `Hotend duty: ${(snap.duty.hotend * 100).toFixed(0)}% | ` +
        `Bed duty: ${(snap.duty.bed * 100).toFixed(0)}% | ` +
        `Power: ${snap.powerW.toFixed(0)} W`;

      hHot.push(snap.temp.hotend);
      hBed.push(snap.temp.bed);
      hChm.push(snap.temp.chamber);
      if (hHot.length > HISTORY_LEN) {
        hHot.shift();
        hBed.shift();
        hChm.shift();
      }
      lHot.setAttribute('points', toPoints(hHot));
      lBed.setAttribute('points', toPoints(hBed));
      lChm.setAttribute('points', toPoints(hChm));
    }, 200);

    return () => {
      clearInterval(timer);
      root.remove();
    };
  },
};
