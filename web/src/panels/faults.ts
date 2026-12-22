// Faults & Inputs panel: toggles for every Ad5mFault and Ad5mInput with a
// one-line description of what physically happens.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend } from '../twin/backend';
import { Ad5mFault, Ad5mInput } from '../twin/layout.gen';
import type { Panel } from './panel';
import { isHostVisible } from './visibility';

/** How long a click is kept before the backend state wins again. */
const SETTLE_MS = 1000;

const FAULT_ITEMS: { bit: number; label: string; desc: string }[] = [
  { bit: Ad5mFault.AD5M_FAULT_THERM_HOTEND_OPEN, label: 'Hotend therm open', desc: 'Open circuit; ADC reads extreme cold.' },
  { bit: Ad5mFault.AD5M_FAULT_THERM_HOTEND_SHORT, label: 'Hotend therm short', desc: 'Shorted sensor; ADC reads over-temp.' },
  { bit: Ad5mFault.AD5M_FAULT_THERM_BED_OPEN, label: 'Bed therm open', desc: 'Bed thermistor disconnected.' },
  { bit: Ad5mFault.AD5M_FAULT_THERM_HOTEND_LOOSE, label: 'Hotend therm loose', desc: 'Still wired but off the part; reads the air.' },
  { bit: Ad5mFault.AD5M_FAULT_THERM_BED_LOOSE, label: 'Bed therm loose', desc: 'Still wired but off the part; reads the air.' },
  { bit: Ad5mFault.AD5M_FAULT_HEATER_HOTEND_DEAD, label: 'Hotend heater dead', desc: 'Cartridge draws no power; cools to ambient.' },
  { bit: Ad5mFault.AD5M_FAULT_HEATER_HOTEND_STUCK_ON, label: 'Hotend stuck on', desc: 'MOSFET shorted; runaway heating.' },
  { bit: Ad5mFault.AD5M_FAULT_HEATER_BED_DEAD, label: 'Bed heater dead', desc: 'Bed heater open; cools to ambient.' },
  { bit: Ad5mFault.AD5M_FAULT_NOZZLE_CLOG, label: 'Nozzle clog', desc: 'Extrusion blocked; filament builds pressure.' },
  { bit: Ad5mFault.AD5M_FAULT_BED_DETACH, label: 'Bed detach', desc: 'Print loses adhesion from build plate.' },
  { bit: Ad5mFault.AD5M_FAULT_AXIS_BLOCKED, label: 'Axis blocked', desc: 'Mechanical jam causes CoreXY step loss.' },
  { bit: Ad5mFault.AD5M_FAULT_FAN_HEATBREAK_DEAD, label: 'Heatbreak fan dead', desc: 'Zero airflow across heatbreak fins.' },
  { bit: Ad5mFault.AD5M_FAULT_EBOARD_UART_CUT, label: 'Eboard UART cut', desc: 'UART1 link to toolhead MCU dropped.' },
];

const INPUT_ITEMS: { bit: number; label: string; desc: string }[] = [
  { bit: Ad5mInput.AD5M_IN_FILAMENT, label: 'Filament present', desc: 'Runout switch closed when loaded.' },
  { bit: Ad5mInput.AD5M_IN_DOOR_CLOSED, label: 'Door closed', desc: 'Front enclosure door interlock.' },
  { bit: Ad5mInput.AD5M_IN_LID_CLOSED, label: 'Lid closed', desc: 'Top cover interlock switch.' },
  { bit: Ad5mInput.AD5M_IN_PROBE, label: 'Probe triggered', desc: 'Bed levelling probe contact.' },
  { bit: Ad5mInput.AD5M_IN_POWER_BTN, label: 'Power button', desc: 'Front panel power button pressed.' },
  { bit: Ad5mInput.AD5M_IN_USB_STICK, label: 'USB stick', desc: 'Mass storage device inserted.' },
];

export const faultsPanel: Panel = {
  id: 'faults',
  title: 'Faults & Inputs',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = document.createElement('section');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Fault injection and physical inputs');
    root.style.cssText =
      'display:flex;flex-direction:column;gap:8px;background:var(--surface);color:var(--text);' +
      'border:1px solid var(--line);border-radius:var(--radius);padding:10px;font-family:var(--font-ui);font-size:11px;';

    const title = document.createElement('strong');
    title.style.fontSize = '13px';
    title.textContent = 'Faults & Inputs';
    root.appendChild(title);

    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:4px;';

    const toggles: { cb: HTMLInputElement; op: 'fault' | 'input'; bit: number; changedAt: number }[] = [];
    const mkToggle = (item: { bit: number; label: string; desc: string }, op: 'fault' | 'input') => {
      const label = document.createElement('label');
      label.style.cssText =
        'display:flex;align-items:flex-start;gap:6px;padding:4px 6px;background:var(--surface-2);' +
        'border:1px solid var(--line);border-radius:3px;cursor:pointer;';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      const toggle = { cb, op, bit: item.bit, changedAt: -Infinity };
      toggles.push(toggle);
      cb.addEventListener('change', () => {
        toggle.changedAt = performance.now();
        if (op === 'fault') twin.send({ op: 'fault', bit: item.bit, on: cb.checked });
        else twin.send({ op: 'input', bit: item.bit, active: cb.checked });
      });
      const text = document.createElement('div');
      const name = document.createElement('div');
      name.style.fontWeight = '600';
      name.textContent = item.label;
      const desc = document.createElement('div');
      desc.style.cssText = 'font-size:10px;color:var(--muted);';
      desc.textContent = item.desc;
      text.append(name, desc);
      label.append(cb, text);
      grid.appendChild(label);
    };

    for (const f of FAULT_ITEMS) mkToggle(f, 'fault');
    for (const inp of INPUT_ITEMS) mkToggle(inp, 'input');

    // The backend owns the state: it may start later, or change by itself.
    const sync = () => {
      const snap = twin.snapshot();
      if (!snap || !isHostVisible(host)) return;
      for (const t of toggles) {
        if (performance.now() - t.changedAt < SETTLE_MS) continue;
        t.cb.checked = ((t.op === 'fault' ? snap.faults : snap.inputs) & t.bit) !== 0;
      }
    };

    root.appendChild(grid);
    host.appendChild(root);
    sync();
    const timer = setInterval(sync, 250);

    return () => {
      clearInterval(timer);
      root.remove();
    };
  },
};
