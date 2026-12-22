// MMIO Trace panel: live list with region and register name lookup, filter, pause.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MmioEvent, TwinBackend } from '../twin/backend';
import type { Panel } from './panel';
import { fmtOffset, lookupRegister } from './regs';
import { fmtHex, isHostVisible } from './visibility';

const MAX_ROWS = 200;

export const mmioTracePanel: Panel = {
  id: 'mmio-trace',
  title: 'MMIO Trace',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = document.createElement('section');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'MMIO Trace');
    root.style.cssText =
      'display:flex;flex-direction:column;gap:6px;background:var(--surface);color:var(--text);' +
      'border:1px solid var(--line);border-radius:var(--radius);padding:10px;font-family:var(--font-mono);font-size:11px;';

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';
    const title = document.createElement('strong');
    title.style.fontFamily = 'var(--font-ui)';
    title.style.fontSize = '13px';
    title.textContent = 'MMIO Trace';

    const filter = document.createElement('input');
    filter.type = 'search';
    filter.placeholder = 'Region or register';
    filter.setAttribute('aria-label', 'Filter MMIO trace');
    filter.style.cssText =
      'margin-left:auto;background:var(--surface-2);color:var(--text);border:1px solid var(--line);' +
      'border-radius:3px;padding:2px 6px;font-size:11px;font-family:var(--font-mono);width:150px;';

    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.textContent = 'Pause';
    pauseBtn.setAttribute('aria-pressed', 'false');
    pauseBtn.style.cssText =
      'background:var(--surface-2);color:var(--text);border:1px solid var(--line);border-radius:3px;padding:2px 8px;cursor:pointer;font-size:11px;';

    let paused = false;
    pauseBtn.addEventListener('click', () => {
      paused = !paused;
      pauseBtn.textContent = paused ? 'Resume' : 'Pause';
      pauseBtn.setAttribute('aria-pressed', String(paused));
    });

    header.append(title, filter, pauseBtn);

    const list = document.createElement('div');
    list.setAttribute('role', 'log');
    list.setAttribute('aria-label', 'MMIO register access log');
    list.style.cssText =
      'height:180px;overflow-y:auto;background:var(--surface-2);border:1px solid var(--line);border-radius:3px;padding:4px;';

    root.append(header, list);
    host.appendChild(root);

    const ring: MmioEvent[] = [];

    const render = () => {
      if (!isHostVisible(host)) return;
      // The opening view changes its source while the panel is open.
      const regions = twin.mmioRegions();
      const q = filter.value.trim().toLowerCase();
      const frag = document.createDocumentFragment();
      let shown = 0;
      for (let i = ring.length - 1; i >= 0 && shown < 80; i--) {
        const ev = ring[i]!;
        const reg = regions[ev.region];
        const regName = reg?.name ?? `R${ev.region}`;
        const off = reg ? ev.addr - reg.base : ev.addr;
        const sym = lookupRegister(ev.core, ev.addr)?.name ?? `+${fmtOffset(off)}`;
        const rw = ev.isWrite ? 'W' : 'R';
        const text = `${rw} ${regName}.${sym} ${fmtHex(ev.addr)} = ${fmtHex(ev.value)}`;
        if (q && !text.toLowerCase().includes(q)) continue;
        const row = document.createElement('div');
        row.style.cssText = `white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:${ev.isWrite ? 'var(--write)' : 'var(--read)'};`;
        row.textContent = text;
        frag.appendChild(row);
        shown++;
      }
      list.replaceChildren(frag);
    };

    const unsub = twin.onMmio((events) => {
      if (paused) return;
      for (const ev of events) {
        ring.push(ev);
        if (ring.length > MAX_ROWS) ring.shift();
      }
    });

    const timer = setInterval(render, 200);
    filter.addEventListener('input', render);

    return () => {
      clearInterval(timer);
      unsub();
      root.remove();
    };
  },
};
