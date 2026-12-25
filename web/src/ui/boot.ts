// How far the start of the browser machine has got, for the start panel. All
// of it comes from the machine.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Trouble } from '../fetch-bytes';
import { button, clock } from './controls';
import type { BrowserMachine, DiskUse, Progress } from './machine';

/** Against the real printer, whose clock runs like ours. */
export const speedText = (x: number): string => `${x.toFixed(2)} times the real speed`;

/** Measured in Chromium on one fast computer, see docs/running.md. */
const FORGE_X = 'With Forge-X a start takes about three minutes on a fast computer, and five to six for its first start.';
const STARTING = 'Waiting times are skipped until Klipper is ready. After that this printer is never faster than a real one, and clearly slower while it prints.';

/** Of the printer's own clock. A step takes 15 s at most in a usual start, and 65 s in the one after an update, which writes both boards. */
const LONG_S = 120;

/** What a start takes. Not said of an install, which takes longer and ends with a message instead of the next step. */
export const startingText = (p: Pick<Progress, 'installs' | 'forgeX'>): string => (p.installs ? '' : `${p.forgeX ? FORGE_X : 'This takes about two minutes on a fast computer.'} ${STARTING}`);

/** Of an own image: from where it starts. */
export const imageText = (direct: boolean): string => (direct
  ? 'Your image has no boot loader that could start, so its kernel is started directly, without U-Boot.'
  : 'Your image starts from its own boot loader, like the printer.');

/** Said while a package is installed, and when no step has come for LONG_S. Else empty. */
export const longText = (p: Pick<Progress, 'still' | 'installs' | 'shown'>): string => (p.still === null || (!p.installs && p.still < LONG_S) ? '' : (p.installs
  ? 'The printer found a package on the stick. An install takes some minutes. How far it is, when it is done and what to do then stands on its display'
  : `The last step came ${clock(p.still)} of its own clock ago, longer than usual. What the printer reports is in ${p.shown ? 'the tab "Console" of "Instruments"' : 'its console'}`) +
  `${p.shown ? '' : ', after "Watch it start"'}.`);

/** What keeps a file from coming, and the way on. */
class Hindrance {
  readonly root = document.createElement('div');
  private readonly text = document.createElement('p');
  private readonly again: HTMLButtonElement;
  private readonly reload = button('Reload the page', () => location.reload());

  constructor(className: string, again: () => void) {
    this.root.className = className;
    this.root.setAttribute('role', 'alert');
    this.root.hidden = true;
    this.again = button('Try again', again);
    this.again.className = this.reload.className = 'go';
    this.root.append(this.text, this.again, this.reload);
  }

  show(t: Trouble | null, lead = ''): void {
    this.root.hidden = t === null;
    const words = t ? lead + t.text : '';
    if (this.text.textContent !== words) this.text.textContent = words;
    this.again.hidden = t?.state !== 'stopped';
    this.reload.hidden = t?.state !== 'gone';
  }
}

/** What is said of an emulator that stands, and what a new start costs. `disk`: that of the machine, once it is made. */
export function standsText(p: Pick<Progress, 'restored'> & { stands: NonNullable<Progress['stands']> }, disk: Pick<DiskUse, 'stores' | 'shared' | 'recipe'> | null): string {
  const lead = 'The emulator stands still: nothing in it has moved for 30 seconds. If it goes on by itself, this message goes away. If not, start again.';
  const image = disk?.recipe === null ? ' Your image then has to be chosen again.' : '';
  if (disk?.shared && !p.restored) return `${lead} The run of the link is then repeated from its beginning.${p.stands === 'start' ? '' : ' What was done after it is lost.'}`;
  if (p.stands === 'start') return `${lead} ${p.restored ? 'The saved state stays as it is, and the printer goes on from it.' : disk?.stores ? 'The printer had not begun to run, and its disk stays in this browser as it is.' : 'The printer had not begun to run, so nothing is lost.'}${image}`;
  const kept = disk?.stores ? 'Its disk stays in this browser, as after a power cut: only what it was writing at that moment can be missing.' : 'Nothing of it is kept.';
  return `${lead} ${p.stands === 'run' ? 'The printer then starts from power on, and what it was doing, for example a print, is lost. ' : ''}${kept}${p.restored ? ' The saved state stays too.' : ''}${image}`;
}

/** Over the picture, also while the machine starts out of sight: nothing else would lead to the button. */
class Standing {
  readonly root = document.createElement('div');
  private readonly text = document.createElement('p');
  private readonly go: HTMLButtonElement;

  constructor(again: () => void) {
    this.root.className = 'ended standing';
    this.root.setAttribute('role', 'alert');
    this.root.hidden = true;
    this.go = button('Start again', () => {
      // Its end can take some seconds.
      this.go.disabled = true;
      again();
    });
    this.go.className = 'go';
    this.root.append(this.text, this.go);
  }

  show(words: string | null): void {
    // It stays until the page is left.
    if (this.go.disabled) return;
    this.root.hidden = words === null;
    if (words !== null && this.text.textContent !== words) this.text.textContent = words;
  }
}

export class BootView {
  readonly list = document.createElement('section');
  private readonly watch: HTMLButtonElement;
  readonly title = document.createElement('h3');
  private readonly steps = document.createElement('ol');
  /** For screen readers, which hear each step once. */
  private readonly said = document.createElement('p');
  private readonly own = document.createElement('p');
  private readonly note = document.createElement('p');
  /** Where to look when no step comes, as with an image that does not start. */
  private readonly long = document.createElement('p');
  /** A download that does not go on: in the list while the machine starts out of sight, else over the picture. */
  private readonly waits: Hindrance;
  private readonly over: Hindrance;
  readonly notice: HTMLElement;
  private readonly standing = new Standing(() => this.onAgain?.());
  /** Belongs beside `notice`. */
  readonly stands = this.standing.root;
  /** The visitor wants a new start in place of an emulator that stands. */
  onAgain: (() => void) | null = null;
  /** The visitor asked for the start, and the machine shows. */
  onWatch: (() => void) | null = null;

  constructor(private readonly machine: BrowserMachine) {
    this.watch = button('Watch it start', () => {
      machine.show();
      this.onWatch?.();
    });
    this.watch.className = 'go';
    this.title.tabIndex = -1;
    this.list.className = 'boot-steps';
    this.note.className = 'why';
    this.said.className = 'sr';
    this.said.setAttribute('role', 'status');
    this.waits = new Hindrance('hindrance', () => machine.retryDownload());
    this.over = new Hindrance('ended', () => machine.retryDownload());
    this.notice = this.over.root;
    this.list.append(this.title, this.waits.root, this.steps, this.own, this.long, this.note, this.watch, this.said);
    this.update();
  }

  update(): void {
    const p = this.machine.progress();
    this.watch.hidden = p === null || p.shown || p.own === null;
    const seen = p?.steps.some((s) => s.at !== null) === true;
    // Of a machine that stopped, only a start that was cut off is of interest.
    this.list.hidden = p === null || (p.ended !== null && (p.done || !seen));
    const hinders = p === null || p.ended !== null ? null : p.trouble;
    // The words above the list tell a try that goes on by itself.
    this.waits.show(p?.shown || hinders?.state === 'again' ? null : hinders);
    this.over.show(p?.shown ? hinders : null, 'The printer stands still, because a part of its disk does not come. ');
    this.standing.show(p?.stands ? standsText({ ...p, stands: p.stands }, this.machine.disk) : null);
    if (!p) return;
    const doing = hinders?.state === 'again' ? hinders.text.replace(/\.$/, '') : p.doing;
    /** Nothing goes on before the visitor does something. */
    const stands = !p.done && hinders !== null && hinders.state !== 'again';
    this.steps.hidden = p.restored === true || p.off;
    this.note.hidden = (p.restored === true && !p.off) || stands || p.stands !== null;
    this.own.hidden = p.ended !== null || (p.done && p.restored !== false) || (stands && p.own === null && p.restored !== false);
    this.title.textContent = p.ended !== null ? `Its start, until it stopped after ${clock(p.waited)}`
      : p.off ? 'The printer is switched off'
      : p.done ? (p.restored ? 'The saved printer goes on' : 'The printer has started')
      : p.stands ? `The start stands still: ${clock(p.waited)}`
      : stands ? `The start waits for a file: ${clock(p.waited)}` : `The printer ${p.installs ? 'installs a package' : 'is starting'}: ${clock(p.waited)}`;
    this.note.textContent = stands ? '' : p.off ? 'Its power button starts it again.' : p.done || p.ended !== null ? 'Times by your clock, not by the printer\'s.' : [this.machine.own && p.direct !== null ? imageText(p.direct) : '', startingText(p)].filter(Boolean).join(' ');
    if (this.note.textContent === '') this.note.hidden = true;
    this.steps.replaceChildren(...p.steps.map(({ name, at }) => {
      const li = document.createElement('li');
      const time = document.createElement('span');
      time.textContent = at === null ? '' : clock(at);
      li.append(name, time);
      li.toggleAttribute('data-done', at !== null);
      return li;
    }));
    this.long.textContent = p.ended !== null || p.restored === true ? '' : longText(p);
    this.long.hidden = this.long.textContent === '';
    const last = p.steps.findLast((q) => q.at !== null)?.name ?? '';
    if (this.said.textContent !== last) this.said.textContent = last;
    const other = p.restored === false ? 'The saved state cannot go on: it is damaged, or belongs to another image or to another version of this page. So the printer starts from power on. ' : '';
    this.own.textContent = other + (p.done || (stands && !p.own) ? '' : p.own ? `Its own clock: ${clock(p.own.time)}, now at ${speedText(p.own.speed)}.` : `${doing}.`);
  }
}
