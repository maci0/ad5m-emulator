// Motion panel: step rate per motor, CoreXY A/B vs X/Y position, current,
// and stall markers.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend } from '../twin/backend';
import type { Panel } from './panel';
import { isHostVisible } from './visibility';

const MOTORS = ['A', 'B', 'Z', 'E'];

/** Full scale: one CoreXY motor on a 600 mm/s diagonal, 80 steps/mm. */
const FULL_SCALE_HZ = 600 * Math.SQRT2 * 80;

export const motionPanel: Panel = {
  id: 'motion',
  title: 'Motion',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = document.createElement('section');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Motion step rates and CoreXY position');
    root.style.cssText =
      'display:flex;flex-direction:column;gap:6px;background:var(--surface);color:var(--text);' +
      'border:1px solid var(--line);border-radius:var(--radius);padding:10px;font-family:var(--font-mono);font-size:11px;';

    const title = document.createElement('strong');
    title.style.cssText = 'font-family:var(--font-ui);font-size:13px;';
    title.textContent = 'Motion (CoreXY)';

    const posEl = document.createElement('div');
    posEl.style.cssText = 'color:var(--muted);font-size:11px;';
    posEl.textContent = 'X -- Y -- Z -- E --';

    const grid = document.createElement('div');
    grid.style.cssText = 'display:flex;flex-direction:column;gap:4px;';

    const rows = MOTORS.map((name) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:grid;grid-template-columns:46px 1fr 120px;gap:6px;align-items:center;';
      const lbl = document.createElement('span');
      lbl.textContent = name;
      const track = document.createElement('div');
      track.style.cssText = 'height:10px;background:var(--surface-2);border:1px solid var(--line);border-radius:2px;overflow:hidden;';
      const fill = document.createElement('div');
      fill.style.cssText = 'height:100%;width:0%;background:var(--accent);';
      track.appendChild(fill);
      const val = document.createElement('span');
      val.style.cssText = 'text-align:right;font-size:10px;white-space:nowrap;';
      val.textContent = '0 Hz | 0.00 A';
      row.append(lbl, track, val);
      grid.appendChild(row);
      return { fill, val };
    });

    root.append(title, posEl, grid);
    host.appendChild(root);

    const timer = setInterval(() => {
      if (!isHostVisible(host)) return;
      const snap = twin.snapshot();
      if (!snap) return;
      posEl.textContent =
        `X ${snap.pos[0].toFixed(1)}  Y ${snap.pos[1].toFixed(1)}  ` +
        `Z ${snap.pos[2].toFixed(2)}  Fil ${snap.filamentMm.toFixed(1)} mm`;

      for (let i = 0; i < 4; i++) {
        const hz = snap.motorStepHz[i] ?? 0;
        const cur = snap.motorCurrentA[i] ?? 0;
        const stalled = (snap.motorStalled & (1 << i)) !== 0;
        const pct = Math.min(100, (hz / FULL_SCALE_HZ) * 100);
        const r = rows[i]!;
        r.fill.style.width = `${pct.toFixed(1)}%`;
        r.fill.style.background = stalled ? 'var(--danger)' : 'var(--accent)';
        r.val.textContent = `${hz.toFixed(0)} Hz | ${cur.toFixed(2)} A${stalled ? ' [STALL]' : ''}`;
      }
    }, 100);

    return () => {
      clearInterval(timer);
      root.remove();
    };
  },
};
