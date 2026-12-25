// Vitals panel: virtual time, ratio to wall time, boot stage timeline,
// and dropped-record warnings.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend } from '../twin/backend';
import { cpuText, emmcCalculated, emmcText, socText } from '../twin/hardware';
import { facts, machineSpeed, machineTime, make, section, tellSource } from './dom';
import type { Panel } from './panel';
import { STAGES } from './stages';
import { isHostVisible } from './visibility';

export const vitalsPanel: Panel = {
  id: 'vitals',
  title: 'Vitals',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const badge = make('span', 'inst-tag');
    const root = section('Emulator vitals and boot timeline', 'Vitals', badge);
    const { root: numbers, values } = facts(['Printer time'], ['Speed'], ['Display frames'], ['Beads missing']);
    const [time, speed, frames, lost] = values as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
    const stages = STAGES.map((s) => make('li', '', s));
    const { root: board, values: [cpu, soc, emmc] } = facts(['Processor clock'], ['Processor temperature'], ['eMMC']);
    board.classList.add('inst-board');
    const note = make('p', 'inst-small', 'Transfer times of the eMMC above 25 MHz are calculated from the clock, not measured on a printer.');
    root.append(numbers, board, note, make('ol', 'inst-stages', ...stages));
    host.append(root);

    const update = () => {
      if (!isHostVisible(host)) return;
      const snap = twin.snapshot();
      if (!snap) return;
      tellSource(badge, twin);
      time.textContent = `${(machineTime(twin) ?? 0).toFixed(2)} s`;
      speed.textContent = `${(machineSpeed(twin) ?? 0).toFixed(2)}×`;
      frames.textContent = String(snap.fbSeq);
      lost.textContent = String(snap.depDropped);
      lost.toggleAttribute('data-bad', snap.depDropped > 0);
      cpu!.textContent = cpuText(snap.hardware);
      soc!.textContent = socText(snap.hardware);
      emmc!.textContent = emmcText(snap.hardware);
      note.hidden = !emmcCalculated(snap.hardware);
      stages.forEach((li, i) => {
        li.toggleAttribute('data-done', i < snap.bootStage);
        if (i === snap.bootStage) li.setAttribute('aria-current', 'step');
        else li.removeAttribute('aria-current');
      });
    };
    update();
    const timer = setInterval(update, 150);

    return () => {
      clearInterval(timer);
      root.remove();
    };
  },
};
