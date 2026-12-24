// The example prints: one press puts one on the stick, and the page shows the
// way to it as for a file of the visitor. In the card that the page opens
// with, in the start panel and in the tab "USB stick".
// SPDX-License-Identifier: GPL-2.0-or-later

import { type Example, EXAMPLES, loadExample, pictureOf } from '../disk/examples';
import { button } from './controls';
import { icon } from './icon';
import type { StickControl } from './stick';
import './examples.css';

/** The one that was pressed last: on its way, or why it did not come. */
interface Step { of: Example; why: string | null }

const minutes = (seconds: number): string => `${Math.max(1, Math.round(seconds / 60))}\u00a0min`;

export class Examples {
  step: Step | null = null;
  private task: AbortController | null = null;
  private readonly draws: (() => void)[] = [];

  constructor(private readonly stick: Pick<StickControl, 'bring' | 'failure'>, private readonly load: typeof loadExample = loadExample) {}

  /** The visitor wants this one, in place of another that is still on its way. Whether it is on the stick, in the port. */
  async choose(of: Example): Promise<boolean> {
    this.task?.abort();
    const mine = this.task = new AbortController();
    const show = (step: Step | null) => {
      if (this.task !== mine) return;
      this.step = step;
      for (const draw of this.draws) draw();
    };
    show({ of, why: null });
    try {
      const file = await this.load(of, { signal: mine.signal });
      if (this.task !== mine) return false;
      // The stick tells the rest, also a question that it has.
      show(null);
      if (await this.stick.bring([file])) return true;
      // Its reason may be out of view here.
      const { failure } = this.stick;
      if (failure !== '') show({ of, why: failure });
      return false;
    } catch (e) {
      show({ of, why: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }

  /** All of them. `done`: one is on the stick. */
  list(done: () => void = () => {}): HTMLElement {
    const root = document.createElement('div');
    root.className = 'examples';
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', 'Example prints');
    const rows = EXAMPLES.map((of) => {
      const text = (name: string, words: string) => Object.assign(document.createElement('span'), { className: `example-${name}`, textContent: words });
      const picture = Object.assign(document.createElement('img'), { alt: '', width: 72, height: 54, loading: 'lazy', src: pictureOf(of) });
      const line = text('line', of.line);
      const b = button('', () => void this.choose(of).then((on) => on && done()));
      b.className = 'example';
      // The blanks part the words for a screen reader.
      b.append(picture, text('name', of.name), ' ', text('time', minutes(of.seconds)), ' ', line);
      return { of, b, line };
    });
    const note = document.createElement('p');
    note.className = 'examples-note';
    note.textContent = 'The time is for the print alone. Before it the printer heats up and measures its height, about 6\u00a0minutes, with Forge-X about 8. In a browser its clock is often slower than yours.';
    const said = document.createElement('p');
    said.className = 'sr';
    said.setAttribute('role', 'status');
    root.append(...rows.map((r) => r.b), note, said);
    this.draws.push(() => {
      for (const { of, b, line } of rows) {
        const mine = this.step?.of === of ? this.step : null;
        b.toggleAttribute('data-failed', mine !== null && mine.why !== null);
        b.setAttribute('aria-busy', String(mine?.why === null));
        const words = mine === null ? of.line : mine.why === null ? 'Loading.' : `${mine.why} Press to try again.`;
        if (line.textContent !== words) line.textContent = words;
      }
      said.textContent = this.step === null ? '' : this.step.why ?? `Loading ${this.step.of.name}.`;
    });
    return root;
  }

  /** The list behind a button, for places with other things in them. */
  folded(): { toggle: HTMLButtonElement; list: HTMLElement } {
    const toggle = button('Print an example', () => {
      fold(!list.hidden);
      // The list is longer than most of the places that it opens in.
      if (!list.hidden) toggle.scrollIntoView({ block: 'start' });
    });
    toggle.className = 'examples-toggle';
    toggle.append(icon('more'));
    const fold = (away: boolean) => {
      list.hidden = away;
      toggle.setAttribute('aria-expanded', String(!away));
    };
    const list = this.list(() => {
      // The button that had the focus goes with the list.
      const held = list.contains(document.activeElement);
      fold(true);
      if (held) toggle.focus();
    });
    fold(true);
    return { toggle, list };
  }
}
