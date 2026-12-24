// Names every fault that is set and what it does to the picture, beside it.
// SPDX-License-Identifier: GPL-2.0-or-later

import { GLOW_FROM } from '../scene/dims';
import type { TwinSnapshot } from '../twin/backend';
import { Ad5mFault, Ad5mInput } from '../twin/layout.gen';
import { button } from './controls';
import { drawn } from './icon';

/** The simulated run follows its path whatever happens: it has no material flow, no blocked axis and no board that answers. */
const PRINTS_ON = ' The simulated run prints on regardless.';

const FAULTS: readonly (readonly [bit: number, text: (s: TwinSnapshot, simulated: boolean) => string])[] = [
  [Ad5mFault.AD5M_FAULT_HEATER_HOTEND_STUCK_ON, (s) => `Nozzle heater stuck on, ${s.temp.hotend.toFixed(0)} °C.`],
  [Ad5mFault.AD5M_FAULT_HEATER_HOTEND_DEAD, (s) => `Nozzle heater dead, ${s.temp.hotend.toFixed(0)} °C.`],
  [Ad5mFault.AD5M_FAULT_HEATER_BED_DEAD, (s) => `Bed heater dead, ${s.temp.bed.toFixed(0)} °C.`],
  [Ad5mFault.AD5M_FAULT_THERM_HOTEND_OPEN, () => 'Nozzle sensor broken: the board reads it as cold.'],
  [Ad5mFault.AD5M_FAULT_THERM_HOTEND_SHORT, () => 'Nozzle sensor shorted: the board reads it as too hot.'],
  [Ad5mFault.AD5M_FAULT_THERM_BED_OPEN, () => 'Bed sensor broken: the board reads it as cold.'],
  [Ad5mFault.AD5M_FAULT_THERM_HOTEND_LOOSE, (s) => `Nozzle sensor hangs in the air: the board reads the air, the nozzle is at ${s.temp.hotend.toFixed(0)} °C.`],
  [Ad5mFault.AD5M_FAULT_THERM_BED_LOOSE, (s) => `Bed sensor hangs in the air: the board reads the air, the bed is at ${s.temp.bed.toFixed(0)} °C.`],
  [Ad5mFault.AD5M_FAULT_NOZZLE_CLOG, (_, simulated) => `Nozzle clogged.${simulated ? PRINTS_ON : ''}`],
  [Ad5mFault.AD5M_FAULT_BED_DETACH, () => 'Print loose on the plate. How it slides and where strands fall is drawn, not computed.'],
  [Ad5mFault.AD5M_FAULT_AXIS_BLOCKED, (s, simulated) => (simulated ? `Axis blocked.${PRINTS_ON}` : s.motorStalled & 3 ? 'Axis blocked: the motors lose steps.' : 'Axis blocked.')],
  [Ad5mFault.AD5M_FAULT_FAN_HEATBREAK_DEAD, () => 'Heat sink fan stopped.'],
  [Ad5mFault.AD5M_FAULT_EBOARD_UART_CUT, (_, simulated) => `Cable to the toolhead board cut.${simulated ? PRINTS_ON : ''}`],
];

/** A number and its unit stay on one line. */
const joined = (text: string) => text.replaceAll(' °C', '\u00a0°C');

export function alertsOf(s: TwinSnapshot, simulated: boolean): string[] {
  const out = FAULTS.filter(([bit]) => (s.faults & bit) !== 0).map(([, text]) => text(s, simulated));
  if (s.temp.hotend > GLOW_FROM) out.push('The glow is drawn early: metal glows from about 500 °C.');
  if ((s.inputs & Ad5mInput.AD5M_IN_FILAMENT) === 0) out.push(`No filament at the sensor.${simulated ? PRINTS_ON : ''}`);
  return out;
}

/** Changes with every fault and with the filament, not with a temperature. */
export const wrong = (s: Pick<TwinSnapshot, 'faults' | 'inputs'>): string => `${s.faults} ${s.inputs & Ad5mInput.AD5M_IN_FILAMENT}`;

/**
 * When the hidden status line is renewed: at once for a change of the faults,
 * a second after the last new step (a drag along the time bar crosses many),
 * otherwise every 30 s.
 */
export class Telling {
  private at = 0;
  private step: string | null = null;
  private faults = '';

  /** `now` in milliseconds, `faults` from wrong(). True when the line is to be written now. */
  due(now: number, step: string, faults: string): boolean {
    if (step !== this.step) this.at = now + 1000;
    if (faults !== this.faults && this.faults !== '') this.at = now;
    this.step = step;
    this.faults = faults;
    if (now < this.at) return false;
    this.at = now + 30_000;
    return true;
  }
}

/** A line above the faults, with a button when the visitor can close it. */
export interface Note {
  text: string;
  /** Marked like a fault of the printer. */
  fault?: boolean;
  close?: () => void;
}

export class Alerts {
  readonly list = document.createElement('ul');
  private shown = '';

  constructor(host: HTMLElement) {
    this.list.className = 'alerts';
    this.list.setAttribute('aria-label', 'Faults and notes');
    this.list.hidden = true;
    host.append(this.list);
  }

  update(s: TwinSnapshot, simulated: boolean, notes: readonly Note[]): void {
    const now: Note[] = [...notes, ...alertsOf(s, simulated).map((text) => ({ text, fault: true }))];
    const key = now.map((n) => n.text).join('\n');
    if (key === this.shown) return;
    this.shown = key;
    this.list.hidden = now.length === 0;
    now.forEach(({ text, fault, close }, i) => {
      const li = this.list.children[i] ?? this.list.appendChild(document.createElement('li'));
      li.toggleAttribute('data-fault', fault === true);
      // The text says which note it is, so its button is the same too.
      if (li.textContent !== joined(text)) li.replaceChildren(joined(text), ...(close ? [drawn(button('', close), 'close', 'Close this note')] : []));
    });
    while (this.list.children.length > now.length) this.list.lastElementChild!.remove();
  }
}
