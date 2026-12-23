// "Continue where you stopped": what the page remembers about the machine that
// vm/state-store.ts keeps, and the two parts of the start panel that use it.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Picker } from '../disk/source-state';
import { dropState, StorageRefused } from '../vm/state-store';
import { button, clock } from './controls';
import type { BrowserMachine } from './machine';
import { dropPlastic } from './plastic-store';

// Other projects can share the origin (github.io), so the name is specific.
const KEY = 'ad5m-emulator-saved';

export interface Saved {
  /** Firmware of the machine, or null for the visitor's own image, which has to be chosen again. */
  version: string | null;
  /** Wall time of the save, ms. */
  at: number;
  /** The machine's own clock, s. */
  own: number;
  /** Space it takes in this browser. */
  bytes: number;
  /** Maker.build() of the emulator that saved it. */
  build: string;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** For a browser that refuses even to hand out its storage. */
const NOTHING: Store = {
  getItem: () => null,
  setItem: () => { throw new StorageRefused(); },
  removeItem: () => {},
};

export function pageStore(): Store {
  try {
    return localStorage;
  } catch {
    return NOTHING;
  }
}

/** What the visitor reads when a save failed. The machine has gone on by then. */
export function notSaved(err: unknown): string {
  if (err instanceof StorageRefused) return `The machine was not saved, but it goes on running. ${err.message}`;
  return `The machine was not saved: ${(err instanceof Error ? err.message : String(err)).replace(/\.?$/, '.')}`;
}

export function readSaved(store: Store = pageStore()): Saved | null {
  try {
    const v = JSON.parse(store.getItem(KEY) ?? 'null') as Partial<Record<keyof Saved, unknown>> | null;
    if (typeof v !== 'object' || v === null) return null;
    const { version, at, own, bytes, build } = v;
    if (version !== null && typeof version !== 'string') return null;
    if (typeof at !== 'number' || typeof own !== 'number' || typeof bytes !== 'number' || typeof build !== 'string') return null;
    return { version, at, own, bytes, build };
  } catch {
    // Damaged, or this window may not store anything.
    return null;
  }
}

const what = (s: Saved) => (s.version === null ? 'a machine with your own image' : `a machine with firmware ${s.version}`);
const megabytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1e6))} MB`;

export class SavedView {
  /** Above the picker: the way back into the saved machine. */
  readonly offer = document.createElement('section');
  /** Below the start: saves the machine that runs. */
  readonly keep = document.createElement('section');
  /** The next disk is for the saved machine. */
  wanted = false;
  onChange: (() => void) | null = null;
  private saved: Saved | null;
  /** The emulator is another one than the saved machine ran in. */
  private outdated = false;
  private busy = false;
  private readonly said = document.createElement('p');
  private readonly about = document.createElement('p');
  private readonly go: HTMLButtonElement;
  private readonly again = document.createElement('label');
  private readonly save: HTMLButtonElement;
  private picker: Picker | null = null;

  constructor(private readonly machine: BrowserMachine, private readonly store: Store = pageStore()) {
    this.saved = readSaved(store);
    const title = document.createElement('h3');
    title.textContent = 'Continue where you stopped';
    this.go = button('Continue', () => {
      const { picker, saved } = this;
      if (!picker || !saved || saved.version === null) return;
      this.wanted = true;
      void picker.download(saved.version, picker.stored()?.version === saved.version);
    });
    const file = document.createElement('input');
    file.type = 'file';
    file.addEventListener('change', () => {
      const f = file.files?.[0];
      file.value = '';
      if (!f) return;
      this.wanted = true;
      void this.picker?.openImage(f);
    });
    this.again.append('Choose the same image again', file);
    const row = document.createElement('div');
    row.className = 'buttons';
    row.append(this.go, button('Delete the saved machine', () => void this.forget()));
    this.offer.append(title, this.about, this.again, row);
    this.save = button('Save this machine', () => void this.keepIt());
    this.said.setAttribute('role', 'status');
    this.said.textContent = 'To go on from here on your next visit. It is kept in this browser; a private window forgets it when it closes.';
    this.keep.append(this.save, this.said);
    this.offer.className = 'saved';
    this.keep.className = 'saved';
    this.update();
  }

  get has(): boolean {
    return this.saved !== null;
  }

  attach(picker: Picker): void {
    this.picker = picker;
    picker.subscribe((s) => {
      if (s.phase === 'choose') this.wanted = false;
      this.update();
    });
    this.update();
    // The answer can cost the download of the emulator.
    if (!this.saved) return;
    // Without one the machine is offered, and refused later if it does not fit.
    void this.machine.build().then((build) => {
      this.outdated = this.saved !== null && this.saved.build !== build;
      this.update();
    }, () => {});
  }

  update(): void {
    const s = this.saved;
    this.offer.hidden = s === null || this.picker?.state().phase !== 'choose';
    if (s) {
      const offered = !this.outdated && (s.version === null || this.picker?.firmware().some((f) => f.version === s.version) === true);
      const date = new Date(s.at).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' });
      const why = this.outdated
        ? ' It cannot go on: the emulator on this page has changed since, and a saved machine only runs in the one that saved it. Start a new machine below.'
        : offered ? '' : ' This page does not offer that firmware at the moment.';
      this.about.textContent = `Saved here on ${date}: ${what(s)}, ${clock(s.own)} after its power came on.${why}`;
      this.go.hidden = s.version === null || !offered;
      this.again.hidden = s.version !== null || !offered;
    }
    this.keep.hidden = !this.machine.shown || this.machine.progress()?.done !== true;
    this.save.setAttribute('aria-disabled', String(this.busy));
  }

  private async forget(): Promise<void> {
    this.write(null);
    await Promise.all([dropState(), dropPlastic()]);
  }

  private write(s: Saved | null): void {
    this.saved = s;
    this.outdated = false;
    if (s) this.store.setItem(KEY, JSON.stringify(s));
    else this.store.removeItem(KEY);
    this.update();
    this.onChange?.();
  }

  private async keepIt(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.said.textContent = 'Saving. The machine stands still for a moment.';
    this.update();
    try {
      const p = this.picker?.state();
      const { bytes, own } = await this.machine.save(() => this.write(null));
      this.write({ version: p?.phase === 'ready' ? p.version : null, at: Date.now(), own, bytes, build: await this.machine.build() });
      this.said.textContent = `Saved at ${clock(own)} of its own clock. It takes ${megabytes(bytes)} in this browser. On your next visit choose "Continue the live machine".`;
    } catch (err) {
      this.said.textContent = notSaved(err);
    } finally {
      this.busy = false;
      this.update();
    }
  }
}
