// Buttons and selects over the stage. They change the view directly and the
// printer only through TwinBackend commands.
// SPDX-License-Identifier: GPL-2.0-or-later

import { BEAD_VIEWS, type BeadView } from '../scene/beads';

/** With one full stop at its end. */
export const sentence = (text: string): string => text.replace(/\.?$/, '.');

/** Minutes and seconds. */
export function clock(s: number): string {
  const t = Math.max(0, Math.floor(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

export function button(label: string, onClick: (b: HTMLButtonElement) => void, pressed?: boolean): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  if (pressed !== undefined) b.setAttribute('aria-pressed', String(pressed));
  b.addEventListener('click', () => onClick(b));
  return b;
}

export function select(label: string, options: readonly (readonly [string, string])[], value: string, onChange: (v: string) => void): HTMLLabelElement {
  const l = document.createElement('label');
  l.className = 'tool';
  const name = document.createElement('span');
  name.textContent = label;
  l.append(name);
  const s = document.createElement('select');
  for (const [v, t] of options) s.add(new Option(t, v, v === value, v === value));
  s.addEventListener('change', () => onChange(s.value));
  l.append(s);
  return l;
}

export const FILAMENTS = [
  ['#e3d51c', 'Yellow'],
  ['#c9281f', 'Red'],
  ['#1f5fbf', 'Blue'],
  ['#2f8f4e', 'Green'],
  ['#e9e7e0', 'White'],
  ['#2a2b2e', 'Black'],
] as const;

/** Ink or paper, whichever reads better on the filament colour. */
export function inkOn(hex: string): string {
  const lin = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const y = 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
  return (y + 0.05) / 0.06 > 1.05 / (y + 0.05) ? '#14201f' : '#ffffff';
}

const VIEW_TEXT: Record<BeadView, [string, string]> = {
  plastic: ['Plastic', ''],
  speed: ['Speed', 'mm/s'],
  temperature: ['Nozzle temperature', '°C'],
  flow: ['Flow', 'mm³/s'],
  fan: ['Part fan', '%'],
};
export const VIEW_OPTIONS = BEAD_VIEWS.map((v) => [v, VIEW_TEXT[v][0]] as const);

/** Same stops as ramp() in the bead shader, in sRGB. */
const RAMP = 'linear-gradient(90deg, rgb(75 89 158), rgb(39 162 190), rgb(89 203 170), rgb(227 224 101), rgb(248 149 85))';
const HEAT = 'linear-gradient(90deg, #1b0c34, #82138b 28%, #d14a99 45%, #f89b62 65%, #ffdc72 85%, #fffcef)';

export function showLegend(host: HTMLElement, view: BeadView, range: readonly [number, number], thermal: boolean): void {
  host.hidden = view === 'plastic' && !thermal;
  if (host.hidden) return;
  const [name, unit] = thermal ? ['Surface temperature', '°C'] : VIEW_TEXT[view];
  const bar = document.createElement('i');
  bar.style.background = thermal ? HEAT : RAMP;
  const ends = range.map((v) => Object.assign(document.createElement('small'), { textContent: `${v} ${unit}` }));
  host.replaceChildren(Object.assign(document.createElement('span'), { textContent: name }), ends[0]!, bar, ends[1]!);
}
