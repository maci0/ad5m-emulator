// Names every fault that is set and what it does to the picture, beside it.
// SPDX-License-Identifier: GPL-2.0-or-later

import { GLOW_FROM } from '../scene/dims';
import type { TwinSnapshot } from '../twin/backend';
import { Ad5mFault, Ad5mInput } from '../twin/layout.gen';

/** twin_state.h of the plant model; take them from Ad5mFault once layout.gen.ts on main has them. */
export const THERM_HOTEND_LOOSE = 1 << 11;
export const THERM_BED_LOOSE = 1 << 12;

/** The simulated run has no material flow, so it cannot stop for a lack of it. */
const PRINTS_ON = ' The simulated run prints on regardless.';

const FAULTS: readonly (readonly [bit: number, text: (s: TwinSnapshot, simulated: boolean) => string])[] = [
  [Ad5mFault.AD5M_FAULT_HEATER_HOTEND_STUCK_ON, (s) => `Hot end heater stuck on, ${s.temp.hotend.toFixed(0)} °C.`],
  [Ad5mFault.AD5M_FAULT_HEATER_HOTEND_DEAD, (s) => `Hot end heater dead, ${s.temp.hotend.toFixed(0)} °C.`],
  [Ad5mFault.AD5M_FAULT_HEATER_BED_DEAD, (s) => `Bed heater dead, ${s.temp.bed.toFixed(0)} °C.`],
  [Ad5mFault.AD5M_FAULT_THERM_HOTEND_OPEN, () => 'Hot end sensor broken: the board reads it as cold.'],
  [Ad5mFault.AD5M_FAULT_THERM_HOTEND_SHORT, () => 'Hot end sensor shorted: the board reads it as too hot.'],
  [Ad5mFault.AD5M_FAULT_THERM_BED_OPEN, () => 'Bed sensor broken: the board reads it as cold.'],
  [THERM_HOTEND_LOOSE, (s) => `Hot end sensor hangs in the air: the board reads the air, the hot end is at ${s.temp.hotend.toFixed(0)} °C.`],
  [THERM_BED_LOOSE, (s) => `Bed sensor hangs in the air: the board reads the air, the bed is at ${s.temp.bed.toFixed(0)} °C.`],
  [Ad5mFault.AD5M_FAULT_NOZZLE_CLOG, (_, simulated) => `Nozzle clogged.${simulated ? PRINTS_ON : ''}`],
  [Ad5mFault.AD5M_FAULT_BED_DETACH, () => 'Print loose on the plate. How it slides and where strands fall is drawn, not computed.'],
  [Ad5mFault.AD5M_FAULT_AXIS_BLOCKED, (s) => (s.motorStalled & 3 ? 'Axis blocked: the motors lose steps.' : 'Axis blocked.')],
  [Ad5mFault.AD5M_FAULT_FAN_HEATBREAK_DEAD, () => 'Hot end fan stopped.'],
  [Ad5mFault.AD5M_FAULT_EBOARD_UART_CUT, () => 'Cable to the toolhead board cut.'],
];

export function alertsOf(s: TwinSnapshot, simulated: boolean): string[] {
  const out = FAULTS.filter(([bit]) => (s.faults & bit) !== 0).map(([, text]) => text(s, simulated));
  if (s.temp.hotend > GLOW_FROM) out.push('The glow is drawn early: metal glows from about 500 °C.');
  if ((s.inputs & Ad5mInput.AD5M_IN_FILAMENT) === 0) out.push(`No filament at the sensor.${simulated ? PRINTS_ON : ''}`);
  return out;
}

export class Alerts {
  private readonly list = document.createElement('ul');
  private shown = '';

  constructor(host: HTMLElement) {
    this.list.className = 'alerts';
    this.list.setAttribute('aria-label', 'Faults and notes');
    this.list.hidden = true;
    host.append(this.list);
  }

  /** `note` comes first when there is one. */
  update(s: TwinSnapshot, simulated: boolean, note: string | null): void {
    const now = [...(note === null ? [] : [note]), ...alertsOf(s, simulated)];
    const key = now.join('\n');
    if (key === this.shown) return;
    this.shown = key;
    this.list.hidden = now.length === 0;
    now.forEach((t, i) => {
      const li = this.list.children[i] ?? this.list.appendChild(document.createElement('li'));
      if (li.textContent !== t) li.textContent = t;
    });
    while (this.list.children.length > now.length) this.list.lastElementChild!.remove();
  }
}
