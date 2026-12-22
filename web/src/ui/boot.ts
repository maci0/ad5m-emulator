// How far the start of the browser machine has got: one line for the header
// and the list for the start panel. All of it comes from the machine.
// SPDX-License-Identifier: GPL-2.0-or-later

import { button, clock } from './controls';
import type { BrowserMachine } from './machine';

/** Against the real printer, whose clock runs like ours. */
export const speedText = (x: number): string => `${x.toFixed(2)} times the real speed`;

export class BootView {
  readonly line = document.createElement('p');
  readonly list = document.createElement('section');
  private readonly watch: HTMLButtonElement;
  private readonly title = document.createElement('h3');
  private readonly steps = document.createElement('ol');
  /** For screen readers, which hear each step once. */
  private readonly said = document.createElement('p');
  private readonly own = document.createElement('p');
  private readonly note = document.createElement('p');

  constructor(private readonly machine: BrowserMachine) {
    this.line.className = 'boot';
    this.watch = button('Watch it start', () => machine.show());
    this.list.className = 'boot-steps';
    this.note.className = 'why';
    this.note.textContent = 'This takes about two minutes on a fast computer. Waiting times are skipped until Klipper is ready. After that the machine is never faster than the real printer, and clearly slower while it prints.';
    this.said.className = 'sr';
    this.said.setAttribute('role', 'status');
    this.list.append(this.title, this.steps, this.own, this.note, this.watch, this.said);
    this.update();
  }

  update(): void {
    const p = this.machine.progress();
    const { failure } = this.machine;
    this.line.hidden = p === null || p.done;
    this.watch.hidden = p === null || p.shown || p.own === null;
    this.list.hidden = p === null && failure === null;
    this.steps.hidden = p === null || p.restored === true;
    this.own.hidden = p === null || (p.done && p.restored !== false);
    this.note.hidden = p === null || p.done || p.restored === true;
    if (!p) {
      this.title.textContent = failure === null ? '' : 'The machine did not start';
      if (failure !== null) {
        this.own.hidden = false;
        this.own.textContent = failure;
      }
      return;
    }
    this.line.textContent = p.shown ? `Klipper is starting, ${clock(p.waited)}` : `Live machine is starting: ${p.doing}, ${clock(p.waited)}`;
    this.title.textContent = p.done ? (p.restored ? 'The saved machine goes on' : 'The machine has started') : `The machine is starting: ${clock(p.waited)}`;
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
