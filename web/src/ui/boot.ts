// How far the start of the browser machine has got: one line for the header
// and the list for the start panel. All of it comes from the machine.
// SPDX-License-Identifier: GPL-2.0-or-later

import { button, clock } from './controls';
import type { BrowserMachine } from './machine';

/** Against the real printer, whose clock runs like ours. */
export const speedText = (x: number): string => `${x.toFixed(2)} times the real speed`;

const STARTING = 'This takes about two minutes on a fast computer. Waiting times are skipped until Klipper is ready. After that the machine is never faster than the real printer, and clearly slower while it prints.';

export class BootView {
  readonly line = document.createElement('p');
  /** Left out where the header has no room for it. */
  private readonly lead = document.createElement('span');
  readonly list = document.createElement('section');
  private readonly watch: HTMLButtonElement;
  readonly title = document.createElement('h3');
  private readonly steps = document.createElement('ol');
  /** For screen readers, which hear each step once. */
  private readonly said = document.createElement('p');
  private readonly own = document.createElement('p');
  private readonly note = document.createElement('p');

  constructor(private readonly machine: BrowserMachine) {
    this.line.className = 'boot';
    this.lead.textContent = 'Live machine is ';
    this.watch = button('Watch it start', () => machine.show());
    this.watch.className = 'go';
    this.title.tabIndex = -1;
    this.list.className = 'boot-steps';
    this.note.className = 'why';
    this.said.className = 'sr';
    this.said.setAttribute('role', 'status');
    this.list.append(this.title, this.steps, this.own, this.note, this.watch, this.said);
    this.update();
  }

  update(): void {
    const p = this.machine.progress();
    this.line.hidden = p === null || p.done || p.ended !== null;
    this.watch.hidden = p === null || p.shown || p.own === null;
    const seen = p?.steps.some((s) => s.at !== null) === true;
    // Of a machine that stopped, only a start that was cut off is of interest.
    this.list.hidden = p === null || (p.ended !== null && (p.done || !seen));
    if (!p) return;
    this.steps.hidden = this.note.hidden = p.restored === true;
    this.own.hidden = p.ended !== null || (p.done && p.restored !== false);
    this.line.replaceChildren(...(p.shown ? ['Starting'] : [this.lead, 'starting']), `: ${p.doing}, ${clock(p.waited)}`);
    this.title.textContent = p.ended !== null ? `Its start, until it stopped after ${clock(p.waited)}`
      : p.done ? (p.restored ? 'The saved machine goes on' : 'The machine has started') : `The machine is starting: ${clock(p.waited)}`;
    this.note.textContent = p.done || p.ended !== null ? 'Times by your clock, not by the one of the machine.' : STARTING;
    this.steps.replaceChildren(...p.steps.map(({ name, at }) => {
      const li = document.createElement('li');
      const time = document.createElement('span');
      time.textContent = at === null ? '' : clock(at);
      li.append(name, time);
      li.toggleAttribute('data-done', at !== null);
      return li;
    }));
    const last = p.steps.findLast((q) => q.at !== null)?.name ?? '';
    if (this.said.textContent !== last) this.said.textContent = last;
    const other = p.restored === false ? 'The saved machine belongs to another image or to an earlier version of this page, so this one starts from power on. ' : '';
    this.own.textContent = other + (p.done ? '' : p.own ? `Its own clock: ${clock(p.own.time)}, now at ${speedText(p.own.speed)}.` : `${p.doing}.`);
  }
}
