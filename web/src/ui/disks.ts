// The disks of the visitor's printers, which last in this browser: what the
// start panel says about them, the way back to the factory state, and the
// notice when there is no room for more.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { StoredDisk } from '../vm/disk-store';
import { button } from './controls';
import type { BrowserMachine } from './machine';

export const megabytes = (bytes: number): string => (bytes < 1e6 ? 'less than 1\u00a0MB' : `${Math.round(bytes / 1e6)}\u00a0MB`);
/** The day stays with its month. */
export const dateText = (ms: number): string => new Date(ms).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' }).replace(' ', '\u00a0');

export const printerName = (version: string | null): string => (version === null ? 'The printer with your own image' : `The printer with firmware ${version}`);

export const diskText = (d: StoredDisk): string =>
  `${printerName(d.version)} has changes on its disk: last used on ${dateText(d.used)}, ${megabytes(d.bytes)} in this browser.${d.forgeX === null ? '' : ` Forge-X ${d.forgeX} was on it at its last start.`} It starts with them.`;

/** `ran`: the printer on this page. Its present size stands above the question; the stored one is older. */
export const resetText = (d: StoredDisk, withSaved: boolean, ran: boolean): string =>
  `Delete everything that ${printerName(d.version).replace('The', 'the')} has written to its disk since ${d.version === null ? 'its first start here' : 'it was new'}${ran ? '' : `, ${megabytes(d.bytes)}, last used on ${dateText(d.used)}`}?` +
  `${withSaved ? ' The saved machine needs this disk and is deleted too.' : ''} This cannot be undone.`;

/** An own image is not the factory's: the reset leads back to the image. */
export const doneText = (d: StoredDisk): string => `${printerName(d.version)} is ${d.version === null ? 'back to that image' : 'as it came from the factory'}.`;

/** The printer that was used last, of those that a page with the firmware `offered` can start. */
export function lastUsed(disks: readonly StoredDisk[], offered: readonly { version: string }[]): StoredDisk | null {
  const all = disks.filter((d) => d.version === null || offered.some((f) => f.version === d.version));
  return all.reduce<StoredDisk | null>((a, d) => (a && a.used >= d.used ? a : d), null);
}

/** The parts of vm/disk-store.ts and vm/stored-machine.ts that are used. */
export interface DiskStore {
  list(): Promise<StoredDisk[]>;
  reset(id: string): Promise<void>;
  /** The kept machine depends on this disk. */
  savedNeeds(id: string): Promise<boolean>;
  /** The browser may delete the disks when it needs room. */
  safe(): Promise<boolean>;
}

/** Loads the code of the store with the first use. */
export const browserDisks: DiskStore = {
  list: async () => (await import('../vm/disk-store')).storedDisks(),
  reset: async (id) => (await import('../vm/stored-machine')).resetToBase(id),
  savedNeeds: async (id) => (await (await import('../vm/state-store')).keptState())?.disk?.id === id,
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
  onReset: ((disk: StoredDisk, ran: boolean) => void) | null = null;
  private disks: StoredDisk[] = [];
  private readonly rows = document.createElement('div');
  private readonly about = document.createElement('p');
  private readonly actions = document.createElement('div');
  private readonly said = document.createElement('p');
  private readonly saidRunning = document.createElement('p');
  private safe = true;
  private seen = '';
  /** The rows in view, as text. */
  private drawn = '';

  constructor(private readonly machine: BrowserMachine, open: () => void, private readonly store: DiskStore = browserDisks) {
    this.list.className = this.running.className = 'saved';
    this.list.hidden = this.running.hidden = true;
    const title = (text: string) => {
      const h = document.createElement('h3');
      h.textContent = text;
      return h;
    };
    for (const p of [this.said, this.saidRunning]) p.setAttribute('role', 'status');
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
    why.textContent = 'The printer stands still: this browser has no space left for its disk. Nothing is lost so far. Make room, for example by deleting files on this computer, the saved machine or a printer that you no longer need, then try again.';
    this.full.append(why, button('Try again', () => machine.retryDisk()));
    this.update();
  }

  /** Read again what is stored. */
  async refresh(): Promise<void> {
    this.disks = await this.store.list().catch(() => []);
    this.safe = await this.store.safe();
    this.draw();
    this.update();
  }

  last(offered: readonly { version: string }[]): StoredDisk | null {
    return lastUsed(this.disks, offered);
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
      this.draw();
    }
    if (!d) return;
    this.about.textContent = d.shared
      ? 'This printer came from a link. What it writes to its disk is gone when the page is closed. Your own printers are not touched.'
      : !d.stores
      ? 'This window does not let the page store anything. What the printer writes to its disk is gone when it is switched off or the page is closed.'
      : `What the printer writes to its disk is kept in this browser by itself, ${d.bytes < 1e5 ? 'nothing yet' : `${megabytes(d.bytes)} so far`}. ` +
        'Closing the page is like pulling the plug: the next start takes up the disk as it was. A private window forgets it when it closes.' +
        `${this.safe ? '' : ' The browser may delete it when the computer runs out of space.'}`;
  }

  private draw(): void {
    const rows = this.disks.filter((d) => d.id !== this.machine.disk?.id);
    // What became of the last one is still said.
    this.list.hidden = rows.length === 0 && this.said.textContent === '';
    // New rows would take away a question that was asked while the disks were read again.
    const drawn = JSON.stringify(rows);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    this.rows.replaceChildren(...rows.map((d) => {
      const row = document.createElement('div');
      const text = document.createElement('p');
      text.textContent = diskText(d);
      const buttons = document.createElement('div');
      buttons.className = 'buttons';
      buttons.append(button('Reset to factory state', (b) => void this.ask(d, buttons, b, this.said, false)));
      row.append(text, buttons);
      return row;
    }));
  }

  private async askRunning(from: HTMLButtonElement): Promise<void> {
    await this.refresh();
    const d = this.disks.find((q) => q.id === this.machine.disk?.id);
    if (d) await this.ask(d, this.actions, from, this.saidRunning, true);
    else this.saidRunning.textContent = 'This printer has nothing on its disk that could be deleted.';
  }

  /** One question in place of the buttons. */
  private async ask(d: StoredDisk, buttons: HTMLElement, from: HTMLButtonElement, said: HTMLElement, ran: boolean): Promise<void> {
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
    const keep = button('Keep them', () => {
      close();
      from.focus();
    });
    const go = button('Delete the changes', () => void (async () => {
      close();
      said.textContent = 'Deleting.';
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
