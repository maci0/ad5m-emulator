// Register accesses one by one: a list with region and register name lookup, filter, pause.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BackendKind, MmioEvent, TwinBackend } from '../twin/backend';
import { followSwitch, make, section } from './dom';
import type { Panel } from './panel';
import { fmtOffset, lookupRegister } from './regs';
import { fmtHex, isHostVisible } from './visibility';

const MAX_ROWS = 200;

/** What an empty list means. */
const LIVE = 'Nothing yet. Tick the box to list each access of the printer\'s processors.';
const NONE: Record<BackendKind, string> = {
  native: LIVE, wasm: LIVE, synthetic: 'Nothing yet.',
  replay: 'This recording counts the accesses to each block and does not list them. "Memory map" shows the counts.',
};

export const mmioTracePanel: Panel = {
  id: 'mmio-trace',
  title: 'Register accesses',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const filter = document.createElement('input');
    filter.type = 'search';
    filter.placeholder = 'Block or register';
    filter.setAttribute('aria-label', 'Filter the register accesses');

    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.textContent = 'Pause';
    pauseBtn.setAttribute('aria-pressed', 'false');

    let paused = false;
    pauseBtn.addEventListener('click', () => {
      paused = !paused;
      pauseBtn.textContent = paused ? 'Resume' : 'Pause';
      pauseBtn.setAttribute('aria-pressed', String(paused));
    });

    const root = section('Register accesses', 'Register accesses', filter, pauseBtn);
    const list = make('div', 'inst-log');
    list.setAttribute('role', 'log');
    list.setAttribute('aria-label', 'Register accesses, newest first');
    const follow = followSwitch(twin, 'inst-small inst-follow');
    root.append(follow.row, list);
    host.append(root);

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
        const row = make('div', '', text);
        row.dataset['write'] = String(ev.isWrite);
        frag.appendChild(row);
        shown++;
      }
      if (shown === 0) frag.append(make('p', '', q && ring.length > 0 ? 'Nothing here matches the filter.' : NONE[twin.kind]));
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
      follow.stop();
      root.remove();
    };
  },
};
