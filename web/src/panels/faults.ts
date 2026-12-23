// Faults & Inputs panel: toggles for every Ad5mFault and Ad5mInput with a
// one-line description of what physically happens.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend } from '../twin/backend';
import { Ad5mFault, Ad5mInput } from '../twin/layout.gen';
import { make, section } from './dom';
import type { Panel } from './panel';
import { isHostVisible } from './visibility';

/** How long a click is kept before the backend state wins again. */
const SETTLE_MS = 1000;

const FAULT_ITEMS: { bit: number; label: string; desc: string }[] = [
  { bit: Ad5mFault.AD5M_FAULT_THERM_HOTEND_OPEN, label: 'Nozzle sensor: open circuit', desc: 'The board reads extreme cold.' },
  { bit: Ad5mFault.AD5M_FAULT_THERM_HOTEND_SHORT, label: 'Nozzle sensor: short circuit', desc: 'The board reads too much heat.' },
  { bit: Ad5mFault.AD5M_FAULT_THERM_BED_OPEN, label: 'Bed sensor: open circuit', desc: 'The board reads extreme cold.' },
  { bit: Ad5mFault.AD5M_FAULT_THERM_HOTEND_LOOSE, label: 'Nozzle sensor: hangs loose', desc: 'Still wired, but it reads the air.' },
  { bit: Ad5mFault.AD5M_FAULT_THERM_BED_LOOSE, label: 'Bed sensor: hangs loose', desc: 'Still wired, but it reads the air.' },
  { bit: Ad5mFault.AD5M_FAULT_HEATER_HOTEND_DEAD, label: 'Nozzle heater: dead', desc: 'Draws no power, so it cools.' },
  { bit: Ad5mFault.AD5M_FAULT_HEATER_HOTEND_STUCK_ON, label: 'Nozzle heater: stuck on', desc: 'Its switch is shorted: no limit.' },
  { bit: Ad5mFault.AD5M_FAULT_HEATER_BED_DEAD, label: 'Bed heater: dead', desc: 'Draws no power, so it cools.' },
  { bit: Ad5mFault.AD5M_FAULT_NOZZLE_CLOG, label: 'Nozzle: clogged', desc: 'Nothing comes out, pressure builds.' },
  { bit: Ad5mFault.AD5M_FAULT_BED_DETACH, label: 'Print: loose on the plate', desc: 'It has lost its hold.' },
  { bit: Ad5mFault.AD5M_FAULT_AXIS_BLOCKED, label: 'X and Y axis: blocked', desc: 'The motors lose steps.' },
  { bit: Ad5mFault.AD5M_FAULT_FAN_HEATBREAK_DEAD, label: 'Heat sink fan: stopped', desc: 'No air over the cooling fins.' },
  { bit: Ad5mFault.AD5M_FAULT_EBOARD_UART_CUT, label: 'Toolhead cable: cut', desc: 'UART1 to the toolhead board is dead.' },
];

const INPUT_ITEMS: { bit: number; label: string; desc: string }[] = [
  { bit: Ad5mInput.AD5M_IN_FILAMENT, label: 'Filament present', desc: 'Its switch at the sensor is closed.' },
  { bit: Ad5mInput.AD5M_IN_DOOR_CLOSED, label: 'Door closed', desc: 'Switch at the front door.' },
  { bit: Ad5mInput.AD5M_IN_LID_CLOSED, label: 'Lid closed', desc: 'Switch at the top cover.' },
  { bit: Ad5mInput.AD5M_IN_PROBE, label: 'Probe touches', desc: 'Contact of the bed levelling.' },
  { bit: Ad5mInput.AD5M_IN_POWER_BTN, label: 'Power button pressed', desc: 'At the front, beside the display.' },
  { bit: Ad5mInput.AD5M_IN_USB_STICK, label: 'USB stick plugged in', desc: 'At the front, below the button.' },
];

export const faultsPanel: Panel = {
  id: 'faults',
  title: 'Faults & Inputs',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = section('Fault injection and physical inputs', null);
    root.classList.add('inst-switches');

    const toggles: { cb: HTMLInputElement; op: 'fault' | 'input'; bit: number; changedAt: number }[] = [];
    const mkToggle = (item: { bit: number; label: string; desc: string }, op: 'fault' | 'input'): HTMLElement => {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      const toggle = { cb, op, bit: item.bit, changedAt: -Infinity };
      toggles.push(toggle);
      cb.addEventListener('change', () => {
        toggle.changedAt = performance.now();
        if (op === 'fault') twin.send({ op: 'fault', bit: item.bit, on: cb.checked });
        else twin.send({ op: 'input', bit: item.bit, active: cb.checked });
      });
      return make('label', '', cb, make('b', '', item.label), make('span', 'inst-small', item.desc));
    };
    const group = (title: string, items: HTMLElement[]) => make('fieldset', '', make('legend', '', title), make('div', 'inst-set', ...items));
    root.append(group('Faults', FAULT_ITEMS.map((f) => mkToggle(f, 'fault'))), group('Inputs', INPUT_ITEMS.map((i) => mkToggle(i, 'input'))));

    // The backend owns the state: it may start later, or change by itself.
    const sync = () => {
      const snap = twin.snapshot();
      if (!snap || !isHostVisible(host)) return;
      for (const t of toggles) {
        if (performance.now() - t.changedAt < SETTLE_MS) continue;
        t.cb.checked = ((t.op === 'fault' ? snap.faults : snap.inputs) & t.bit) !== 0;
      }
    };

    host.append(root);
    sync();
    const timer = setInterval(sync, 250);

    return () => {
      clearInterval(timer);
      root.remove();
    };
  },
};
