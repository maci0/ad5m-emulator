// What the instruments are built from.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BackendKind, TwinBackend } from '../twin/backend';
import { OpeningView } from '../twin/opening';
import './panels.css';

export function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  e.append(...children);
  return e;
}

/** The frame of an instrument: a named region, with a heading and what stands beside it. */
export function section(name: string, title: string | null, ...beside: Node[]): HTMLElement {
  const root = make('section', 'inst', ...(title === null ? [] : [make('div', 'inst-head', make('h3', '', title), ...beside)]));
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', name);
  return root;
}

/** The same words as the label at the top of the page. */
const SOURCE: Record<BackendKind, string> = { replay: 'Recording', synthetic: 'Simulated run', native: 'Real firmware', wasm: 'Real firmware' };

/** Says in `tag`, beside the heading of an instrument, where its numbers come from. */
export function tellSource(tag: HTMLElement, twin: TwinBackend): void {
  const machine = twin.kind === 'native' || twin.kind === 'wasm';
  const stopped = machine && twin.status().phase === 'error';
  tag.textContent = stopped ? 'Printer stopped' : SOURCE[twin.kind];
  tag.toggleAttribute('data-live', machine && !stopped);
}

/**
 * The switch for the list of single accesses, which costs a live machine time.
 * It is hidden for all others. `stop` belongs to the end of the instrument.
 */
export function followSwitch(twin: TwinBackend, className: string): { row: HTMLElement; stop: () => void } {
  const box = make('input');
  box.type = 'checkbox';
  const row = make('label', className, box, ' Follow single accesses. This slows the printer down.');
  row.hidden = twin.kind !== 'native' && twin.kind !== 'wasm';
  const send = (coreMask: number) => { twin.send({ op: 'mmioTrace', coreMask }); };
  box.addEventListener('change', () => send(box.checked ? 7 : 0));
  return { row, stop: () => { if (box.checked) send(0); } };
}

/** The machine's own clock, s. The opening view has one that runs on over a change of source. */
export function machineTime(twin: TwinBackend): number | null {
  const ns = (twin instanceof OpeningView ? twin.machineTimeNs() : null) ?? twin.snapshot()?.vtimeNs;
  return ns === undefined ? null : Number(ns) / 1e9;
}

/** Machine time per wall time: of a live machine the number in the header, else what the source plays at. */
export const machineSpeed = (twin: TwinBackend): number | null =>
  (twin instanceof OpeningView ? twin.liveRate()?.x : undefined) ?? twin.snapshot()?.timeRatio ?? null;

/** Names above values. The values come back in the order of the names. */
export function facts(...names: (Node | string)[][]): { root: HTMLElement; values: HTMLElement[] } {
  const root = make('dl', 'inst-facts');
  const values = names.map((name) => {
    const value = make('dd', '', '–');
    root.append(make('div', '', make('dt', '', ...name), value));
    return value;
  });
  return { root, values };
}
