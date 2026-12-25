// The disks of the visitor's printers, which last in this browser: what the
// start panel says about them, the way back to the factory state, and the
// notice when there is no room for more.
// SPDX-License-Identifier: GPL-2.0-or-later

import { releaseName } from '../disk/published';
import { DiskInUse, diskInUse, type StoredDisk, storedDisks } from '../vm/disk-store';
import { keptState } from '../vm/state-store';
import { resetToBase } from '../vm/stored-machine';
import { button } from './controls';
import type { BrowserMachine, DiskUse } from './machine';
import { dropPlastic } from './plastic-store';
import { type Base, isPack, lastUsed, PackFinder, type Printer, withBase } from './printers';

export const megabytes = (bytes: number): string => (bytes < 1e6 ? 'less than 1\u00a0MB' : `${Math.round(bytes / 1e6)}\u00a0MB`);
/** The day stays with its month. */
export const dateText = (ms: number): string => new Date(ms).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' }).replace(' ', '\u00a0');

/** `version`: of its base disk. `software`: what is on it now, if that is known. */
export const firmwareName = (version: string, software: string | null | undefined): string => software && software !== version ? `${software} (delivered with ${version})` : version;

export const printerName = ({ version, software }: Pick<StoredDisk, 'version' | 'software'>): string => (version === null ? 'The printer with your own image' : `The printer with firmware ${firmwareName(version, software)}`);

/** What helps a page that is older than what it finds here. */
export const UPDATED = 'The site was updated after the page was opened. Reload the page.';

/** What a new release means for this printer. */
function baseText(base: Base): string {
  if (base === null) return 'It starts with them when you choose the same image again.';
  if (base === 'unread') return 'The page cannot start it yet: it is still looking for the files that this printer was made with. If this stays, reload the page.';
  if (base === 'later') return `It cannot start on this page, which does not know the files that it was made with. ${UPDATED}`;
  if (base === 'newer') return 'It cannot start: it was made with a newer version of this page. Reload the page to get that version. The disk stays as it is in this browser until you delete it. After that a new printer can take its place.';
  if (base === 'gone') return 'It cannot start: the files that it was made with are no longer here, and others would damage its disk. The disk stays in this browser until you delete it.';
  return base.old ? `It was made with an earlier release of this page (${releaseName(base.release ?? '')}) and goes on with the files of that one, in the present emulator. A new printer gets the present files too, and starts as it comes from the factory.` : 'It starts with them.';
}

export const diskText = (d: Printer): string =>
  `${printerName(d)} has changes on its disk: last used on ${dateText(d.used)}, ${megabytes(d.bytes)} in this browser.${d.forgeX === null ? '' : ` Forge-X ${d.forgeX} was on it at its last start.`} ${baseText(d.base)}`;

/** The factory state of such a printer is one that a new printer no longer has. */
const outdated = (base: Base): boolean => base === 'gone' || base === 'newer' || (isPack(base) && base.old);

/** `ran`: the printer on this page. Its present size stands above the question; the stored one is older. */
export const resetText = (d: Printer, withSaved: boolean, ran: boolean): string =>
  `Delete everything that ${printerName(d).replace('The', 'the')} has written to its disk since ${d.version === null ? 'its first start here' : 'it was new'}${ran ? '' : `, ${megabytes(d.bytes)}, last used on ${dateText(d.used)}`}?${d.forgeX === null ? '' : ` Forge-X ${d.forgeX} goes with it.`}` +
  `${withSaved ? ' The saved state needs this disk and is deleted too.' : ''} This cannot be undone.`;

/** What becomes of what a running printer writes. `safe`: the browser does not delete it on its own. */
export const aboutDisk = (d: Pick<DiskUse, 'shared' | 'stores' | 'bytes'>, safe: boolean): string => d.shared
  ? 'This printer came from a link. What it writes to its disk is gone when the page is closed, unless you save the printer. Your own printers are not touched.'
  : !d.stores
  ? 'This window does not let the page store anything. What the printer writes to its disk is gone when it is switched off or the page is closed.'
  : `What the printer writes to its disk is kept in this browser by itself, ${d.bytes < 1e5 ? 'nothing yet' : `${megabytes(d.bytes)} so far`}. ` +
    'Closing the page is like pulling the plug: the next start takes up the disk as it was. A private window forgets it when it closes.' +
    `${safe ? '' : ' The browser may delete it when the computer runs out of space.'}`;

/** An own image is not the factory's: the reset leads back to the image. */
export const doneText = (d: Printer): string => outdated(d.base) ? `${printerName(d)} is deleted.` : `${printerName({ ...d, software: null })} is ${d.version === null ? 'back to that image' : 'as it came from the factory'}.`;

/** The parts of vm/disk-store.ts and vm/stored-machine.ts that are used. */
export interface DiskStore {
  list(): Promise<StoredDisk[]>;
  reset(id: string): Promise<void>;
  /** The kept machine depends on this disk. */
  savedNeeds(id: string): Promise<boolean>;
  /** Another tab runs on it. */
  inUse(id: string): Promise<boolean>;
  /** The browser may delete the disks when it needs room. */
  safe(): Promise<boolean>;
}

export const browserDisks: DiskStore = {
  list: () => storedDisks(),
  reset: async (id) => {
    // The print on the bed belonged to the saved machine.
    if (await resetToBase(id)) await dropPlastic();
  },
  savedNeeds: async (id) => (await keptState())?.disk?.id === id,
  inUse: diskInUse,
  safe: async () => (await navigator.storage.persisted?.().catch(() => false)) ?? false,
};

export class DisksView {
  /** In the start panel, above the choice of the firmware. */
  readonly list = document.createElement('section');
  /** For a running machine: its disk and the reset. */
  readonly running = document.createElement('section');
  /** Among the controls of the printer: the way to `running`. */
  readonly control: HTMLButtonElement;
  /** Always in view while the machine stands still. */
  readonly full = document.createElement('div');
  /** A disk was reset. `ran`: it was that of the machine on this page. */
  onReset: ((disk: Printer, ran: boolean) => void) | null = null;
  /** The visitor wants this one to go on. Its base is a pack. */
  onStart: ((disk: Printer) => void) | null = null;
  /** The printers or what is known of their bases changed. */
  onChange: (() => void) | null = null;
  private disks: Printer[] = [];
  private readonly rows = document.createElement('div');
  private readonly about = document.createElement('p');
  private readonly actions = document.createElement('div');
  private readonly said = document.createElement('p');
  private readonly saidRunning = document.createElement('p');
  private safe = true;
  private seen = '';
  /** The rows in view, as text. */
  private drawn = '';

  constructor(private readonly machine: BrowserMachine, open: () => void, private readonly store: DiskStore = browserDisks, private readonly packs = new PackFinder()) {
    this.list.className = this.running.className = 'saved';
    this.list.hidden = this.running.hidden = true;
    const title = (text: string) => {
      const h = document.createElement('h3');
      h.textContent = text;
      return h;
    };
    for (const p of [this.said, this.saidRunning]) {
      p.setAttribute('role', 'status');
      p.tabIndex = -1;
    }
    this.rows.className = 'disks';
    this.list.append(title('Your printers'), this.rows, this.said);
    this.actions.className = 'buttons';
    this.actions.append(button('Reset to factory state', (b) => void this.askRunning(b)));
    this.running.append(title('The disk of this printer'), this.about, this.actions, this.saidRunning);
    this.control = button('Factory state', () => {
      open();
      this.actions.querySelector('button')?.focus();
    });
    this.full.className = 'ended';
    this.full.setAttribute('role', 'alert');
    this.full.hidden = true;
    const why = document.createElement('p');
    why.textContent = 'The printer stands still: this browser has no space left for its disk. Nothing is lost so far. Make room, for example by deleting files on this computer, the saved state, a kept package or a printer that you no longer need, then try again. A private window has less room than a normal one.';
    this.full.append(why, button('Try again', () => machine.retryDisk()));
    this.update();
  }

  /** Before anything is loaded for its start. Says so in the list if another tab has it. */
  async free(d: Printer): Promise<boolean> {
    const used = await this.store.inUse(d.id);
    this.said.textContent = used ? new DiskInUse().message : '';
    this.draw();
    if (used) this.said.focus();
    return !used;
  }

  /** Read again what is stored. */
  private async read(): Promise<void> {
    const disks = await this.store.list().catch(() => []);
    this.disks = disks.map((d) => withBase(d, this.packs.now(d)));
    this.safe = await this.store.safe();
    this.draw();
    this.update();
    this.onChange?.();
  }

  /** The same, and settles when the base of each is known, which can need the network. */
  async refresh(): Promise<void> {
    await this.read();
    const { disks } = this;
    if (disks.every((d) => d.base !== 'unread')) return;
    const all = await Promise.all(disks.map(async (d) => withBase(d, await this.packs.find(d))));
    // Read again meanwhile.
    if (this.disks !== disks) return;
    this.disks = all;
    this.draw();
    this.onChange?.();
  }

  /** The printer to go on with, of this firmware or of any. */
  last(version?: string): Printer | null {
    return lastUsed(this.disks, version);
  }

  /** Printers with this firmware that are kept here. */
  of(version: string): readonly Printer[] {
    return this.disks.filter((d) => d.version === version);
  }

  /** On every change of the machine. */
  update(): void {
    const d = this.machine.disk;
    this.running.hidden = this.control.hidden = !this.machine.shown || d === null;
    this.full.hidden = d?.full !== true || this.machine.progress()?.ended != null;
    // Its row would offer to reset the disk under the machine.
    if ((d?.id ?? '') !== this.seen) {
      this.seen = d?.id ?? '';
      this.said.textContent = '';
    }
    this.draw();
    if (!d) return;
    this.about.textContent = aboutDisk(d, this.safe);
  }

  private draw(): void {
    const rows = this.disks.filter((d) => d.id !== this.machine.disk?.id);
    // What became of the last one is still said.
    this.list.hidden = rows.length === 0 && this.said.textContent === '';
    // New rows would take away a question that was asked while the disks were read again.
    const idle = this.machine.progress() === null;
    // Which of them is being started is known once its machine is made. None can be deleted under it before that.
    const starts = !idle && this.machine.disk === null;
    const drawn = JSON.stringify([idle, starts, rows]);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    this.rows.replaceChildren(...rows.map((d) => {
      const row = document.createElement('div');
      const text = document.createElement('p');
      text.textContent = diskText(d);
      const buttons = document.createElement('div');
      buttons.className = 'buttons';
      if (idle && isPack(d.base)) buttons.append(button('Start this printer', () => this.onStart?.(d)));
      if (!starts) buttons.append(button(outdated(d.base) ? 'Delete this printer' : 'Reset to factory state', (b) => void this.ask(d, buttons, b, this.said, false)));
      row.append(text, buttons);
      return row;
    }));
  }

  private async askRunning(from: HTMLButtonElement): Promise<void> {
    await this.read();
    const d = this.disks.find((q) => q.id === this.machine.disk?.id);
    if (d) await this.ask(d, this.actions, from, this.saidRunning, true);
    else this.saidRunning.textContent = 'This printer has nothing on its disk that could be deleted.';
  }

  /** One question in place of the buttons. */
  private async ask(d: Printer, buttons: HTMLElement, from: HTMLButtonElement, said: HTMLElement, ran: boolean): Promise<void> {
    const needs = await this.store.savedNeeds(d.id).catch(() => false);
    // After the wait: a second click can come during it.
    if (buttons.parentElement?.querySelector('.question')) return;
    const box = document.createElement('div');
    box.className = 'question';
    const text = document.createElement('p');
    text.textContent = resetText(d, needs, ran);
    const close = () => {
      box.remove();
      buttons.hidden = false;
    };
    const keep = button(outdated(d.base) ? 'Keep it' : 'Keep them', () => {
      close();
      from.focus();
    });
    const go = button(outdated(d.base) ? 'Delete the printer' : 'Delete the changes', () => void (async () => {
      close();
      said.textContent = 'Deleting.';
      // The button that had it is gone.
      said.focus();
      try {
        if (ran) await this.machine.stop();
        await this.store.reset(d.id);
        said.textContent = doneText(d);
        this.onReset?.(d, ran);
      } catch (e) {
        said.textContent = `Nothing was deleted. ${e instanceof Error ? e.message : String(e)}`;
      }
      await this.refresh();
    })());
    go.className = 'danger';
    box.append(text, go, ' ', keep);
    buttons.after(box);
    buttons.hidden = true;
    // Not on the button that deletes.
    keep.focus();
  }
}
