// What the page asks when it opens: watch the recording, or run the real
// firmware. It lies over the lower part of the picture and blocks nothing:
// Escape and a click elsewhere mean the recording.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Firmware } from '../disk/source-state';
import type { StoredDisk } from '../vm/disk-store';
import type { About } from '../vm/state-store';
import { button } from './controls';
import { dateText } from './disks';

/** What a start loads, in bytes. `more`: a part of unknown size comes on top. `local`: none of it over the internet. */
export interface Load { bytes: number; more: boolean; local: boolean }

/** `stored`: bytes of the package that this browser has. `machine`: size of the emulator, if it is known. `pack`: size of another pack for this firmware. */
export function loadOf({ recipe }: Pick<Firmware, 'recipe'>, stored: number, machine: number | undefined, pack?: number): Load {
  return {
    bytes: recipe.ota.size - stored + (pack ?? recipe.base.pack_size) + (machine ?? 0),
    more: machine === undefined,
    local: recipe.ota.sources.every((s) => s.kind === 'local'),
  };
}

const TIME = 'takes about two minutes on a fast computer';
/** docs/running.md has the measurements. */
const FORGE_X_TIME = 'takes about three minutes on a fast computer, five to six the first time with Forge-X';
const loads = (l: Load | null): string => (l ? `${l.more ? 'more than' : 'up to'} ${Math.round(l.bytes / 1e6)}\u00a0MB` : 'the firmware and the emulator');

/** The way to the real firmware that suits this visitor. */
export interface Real {
  title: string;
  text: string;
  /** The machine that is kept, the visitor's printer with its changed disk, or a new one. */
  kind: 'saved' | 'printer' | 'new';
  /** null: the visitor has to choose the image of the own printer again. */
  version: string | null;
}

/**
 * What a visitor has here comes first. `saved` and `printer` only if they can
 * go on, `saved` only if nothing is lost by it. `load` is for `version`.
 */
export function realWay(version: string, load: Load | null, saved: About | null, printer: StoredDisk | null): Real {
  const own = 'Choose the image of your printer again to go on.';
  const time = !saved && printer?.forgeX ? FORGE_X_TIME : TIME;
  const start = load?.local ? `Everything comes from this computer. The start ${time}.` : `This start downloads ${loads(load)}, then ${time}.`;
  if (saved) {
    const then = load?.local ? 'Everything comes from this computer.' : `It downloads ${loads(load)} first.`;
    return {
      kind: 'saved', version: saved.version, title: `Go on where you stopped, ${saved.version === null ? 'with your own image' : `firmware ${saved.software ?? saved.version}`}`,
      text: `The real firmware, saved on ${dateText(saved.at)}. ${saved.version === null ? own : then}`,
    };
  }
  if (printer) {
    return {
      kind: 'printer', version: printer.version, title: `Go on with your printer, ${printer.version === null ? 'your own image' : `firmware ${printer.software ?? printer.version}`}`,
      text: `The real firmware, with ${printer.forgeX === null ? 'the disk' : `Forge-X ${printer.forgeX} and the disk`} as you left it. ${printer.version === null ? own : start}`,
    };
  }
  return {
    kind: 'new', version, title: 'Run the real firmware',
    text: `FlashForge's own software runs in this browser. ${load?.local ? start : `The first start downloads ${loads(load)}, then ${TIME}.`}`,
  };
}

const OTHER = {
  recording: ['Watch the recording', 'The same firmware in this emulator, recorded from power on to a finished print. It is not running now.'],
  simulated: ['Watch the simulated run', 'The printer moves as in a print. No firmware is running.'],
} as const;

export class Choice {
  readonly root = document.createElement('section');
  private readonly title = document.createElement('strong');
  private readonly about = document.createElement('span');
  /** Leads to a saved state that is not the way on offer. */
  private back: HTMLButtonElement | null = null;
  /** What went wrong, where the card covers the note about it. */
  private readonly trouble = document.createElement('p');
  /** The example prints, which can take the place of the ways. */
  examples: HTMLElement | null = null;

  /** `closed`: gets the focus if the card had it. */
  constructor(plays: keyof typeof OTHER, private readonly closed: () => void) {
    this.plays(plays);
    this.root.className = 'choice';
    this.trouble.className = 'choice-trouble';
    this.trouble.hidden = true;
    this.root.hidden = true;
    this.root.setAttribute('aria-label', 'What this page shows');
    document.addEventListener('pointerdown', (e) => {
      if (e.target instanceof Node && !this.root.contains(e.target)) this.close();
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.close();
    });
  }

  /** What there is to watch: a recording that does not load leaves the simulated run. */
  plays(what: keyof typeof OTHER): void {
    const [title, about] = OTHER[what];
    if (this.title.textContent === title) return;
    this.title.textContent = title;
    this.about.textContent = about;
  }

  /**
   * `real`: the way to the real firmware, or why this browser has none. `more` leads to all other ways, `print` asks for a file and leaves the card open.
   * `open`: tell() may follow, so there is room for what it can bring. `saved`: the saved state of this browser, if any.
   * `behind`: it goes on only at the cost of what its printer wrote later, which `more` explains.
   */
  show(real: Real | string, run: () => void, more: () => void, print: () => void, open = false, saved: About | null = null, behind = false): void {
    const way = (kind: 'other' | 'real' | 'none', title: HTMLElement, text: HTMLElement, act?: () => void) => {
      const e = act ? button('', act) : document.createElement('div');
      e.className = 'way';
      e.dataset['way'] = kind;
      e.append(title, text);
      return e;
    };
    const words = (title: string, text: string) => [
      Object.assign(document.createElement('strong'), { textContent: title }), Object.assign(document.createElement('span'), { className: 'way-text', textContent: text }),
    ] as const;
    const leave = (act: () => void) => () => {
      this.root.hidden = true;
      act();
    };
    const other = way('other', this.title, this.about, () => this.close());
    if (typeof real === 'string') this.root.replaceChildren(other, way('none', ...words('Run the real firmware', real)));
    else {
      const go = way('real', ...words(real.title, real.text), leave(run));
      go.toggleAttribute('data-open', open);
      const others = document.createElement('div');
      others.className = 'other-ways';
      this.back = saved && (open || behind) ? button(`Go back to the state saved on ${dateText(saved.at)}`, leave(more)) : null;
      if (this.back) others.append(this.back);
      this.reach(behind);
      const { examples } = this;
      const show = examples && button('Print an example', () => this.browse(true));
      others.append(button('Print a G-code file', print), ...(show ? [show] : []), button('Another version, a file or your own image', leave(more)));
      for (const b of others.children) b.className = 'other-way';
      this.root.replaceChildren(this.trouble, ...(real.kind === 'new' ? [other, go] : [go, other]), others);
      if (examples && show) this.root.append(this.shelf(examples, show));
    }
    this.root.removeAttribute('data-examples');
    this.root.hidden = false;
  }

  /** `from`: gets the focus back. */
  private shelf(examples: HTMLElement, from: HTMLElement): HTMLElement {
    const [shelf, head, title] = [document.createElement('div'), document.createElement('div'), document.createElement('h2')];
    shelf.className = 'choice-examples';
    head.className = 'choice-head';
    title.textContent = 'Print an example';
    head.append(title, button('Back', () => {
      this.browse(false);
      from.focus();
    }));
    shelf.append(head, examples);
    return shelf;
  }

  private browse(on: boolean): void {
    this.root.toggleAttribute('data-examples', on);
    this.root.scrollTop = 0;
    if (on) this.examples?.querySelector('button')?.focus({ preventScroll: true });
  }

  private reach(behind: boolean): void {
    if (this.back) this.back.style.visibility = behind ? '' : 'hidden';
  }

  /** More is known than show() said. The buttons keep their places and the focus. */
  tell({ title, text }: Pick<Real, 'title' | 'text'>, behind = false): void {
    this.reach(behind);
    for (const [e, t] of [['strong', title], ['span', text]] as const) {
      const line = this.root.querySelector(`[data-way="real"] ${e}`);
      if (line && line.textContent !== t) line.textContent = t;
    }
  }

  /** `why`: what went wrong, or ''. `note` tells it too, but not where the card lies over it. */
  tellTrouble(why: string, note: HTMLElement): void {
    const told = !this.trouble.hidden;
    if (why === '' && !told) return;
    // Without the line itself, which can push the card up to the note.
    this.trouble.hidden = true;
    const [card, n] = [this.root, note].map((e) => e.getBoundingClientRect()) as [DOMRect, DOMRect];
    if (why === '' || n.height === 0 || n.bottom <= card.top || n.top >= card.bottom || n.right <= card.left || n.left >= card.right) return;
    if (this.trouble.textContent !== why) this.trouble.textContent = why;
    this.trouble.hidden = false;
    if (!told) this.root.scrollTop = 0;
  }

  /** What plays goes on. */
  close(): void {
    if (this.root.hidden) return;
    const held = this.root.contains(document.activeElement);
    this.root.hidden = true;
    if (held) this.closed();
  }
}
