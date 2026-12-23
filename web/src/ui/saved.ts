// "Continue where you stopped": what the page remembers about the machine that
// vm/state-store.ts keeps, and the two parts of the start panel that use it.
// SPDX-License-Identifier: GPL-2.0-or-later

import { machineDirs, offeredRecipe } from '../disk/published';
import type { Picker } from '../disk/source-state';
import { storedDisks, writtenAfter } from '../vm/disk-store';
import { dropState, keptState, StateFull, stateKey, StorageRefused } from '../vm/state-store';
import { button, clock, sentence } from './controls';
import { dateText, megabytes, UPDATED } from './disks';
import type { BrowserMachine } from './machine';
import { dropPlastic } from './plastic-store';
import { type Base, isPack, PackFinder } from './printers';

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
  /** Recipe of its disk as recipeName() names it. null: an own image, or not noted by an earlier version of this page. */
  recipe: string | null;
}

/** Directory of the emulator that saved this machine, or null if this site no longer has it. */
export async function emulatorOf(build: string, dirs: Promise<readonly string[]> = machineDirs()): Promise<string | null> {
  for (const dir of await dirs) if (await stateKey(`${dir}qemu-system-arm.js`, []) === build) return dir;
  return null;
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
  if (err instanceof StorageRefused || err instanceof StateFull) return `The printer was not saved, but it goes on running. ${err.message}`;
  return sentence(`The printer was not saved: ${err instanceof Error ? err.message : String(err)}`);
}

export function readSaved(store: Store = pageStore()): Saved | null {
  try {
    const v = JSON.parse(store.getItem(KEY) ?? 'null') as Partial<Record<keyof Saved, unknown>> | null;
    if (typeof v !== 'object' || v === null) return null;
    const { version, at, own, bytes, build, recipe } = v;
    if (version !== null && typeof version !== 'string') return null;
    if (typeof at !== 'number' || typeof own !== 'number' || typeof bytes !== 'number' || typeof build !== 'string') return null;
    return { version, at, own, bytes, build, recipe: typeof recipe === 'string' ? recipe : null };
  } catch {
    // Damaged, or this window may not store anything.
    return null;
  }
}

const what = (s: Saved) => (s.version === null ? 'a printer with your own image' : `a printer with firmware ${s.version}`);

/** Only one is kept. */
export const replacesText = (s: Saved): string => ` A new save replaces the one of ${dateText(s.at)}: ${what(s)}, ${clock(s.own)} after its power came on.`;

const LATER = ' The printer has run since and changed its disk. To continue here takes the disk back to the moment of the save: what was written or installed after it is lost. To keep that, start the printer below instead.';

export class SavedView {
  /** Above the picker: the way back into the saved machine. */
  readonly offer = document.createElement('section');
  /** Below the start: saves the machine that runs. */
  readonly keep = document.createElement('section');
  /** For the notice that the browser is full. */
  readonly drop = button('Delete the saved state', () => void this.forget());
  /** The next disk is for the saved machine. */
  wanted = false;
  private saved: Saved | null;
  /** This site no longer has the emulator that the saved machine ran in. */
  private outdated = false;
  /** Because the page is older than the site. */
  private updated = false;
  /** Directory of that emulator if it is not the one of the page. */
  emulator: string | null = null;
  /** What its disk was made from. */
  private base: Base = 'unread';
  /** The printer wrote to its disk after the save. */
  private later = false;
  /** Settles when it is known whether this site has the emulator of the saved machine. */
  private compared: Promise<void> = Promise.resolve();
  private busy = false;
  /** How the last save went. */
  private readonly said = document.createElement('p');
  private readonly about = document.createElement('p');
  /** What a save does. */
  private readonly why = document.createElement('p');
  private readonly go: HTMLButtonElement;
  private readonly again = document.createElement('label');
  private readonly save: HTMLButtonElement;
  private picker: Picker | null = null;

  constructor(private readonly machine: BrowserMachine, private readonly store: Store = pageStore(), private readonly packs = new PackFinder()) {
    this.saved = readSaved(store);
    const title = (text: string) => {
      const h = document.createElement('h3');
      h.textContent = text;
      return h;
    };
    this.go = button('Continue', () => this.resume());
    this.go.className = 'go';
    const file = document.createElement('input');
    file.type = 'file';
    file.className = 'go';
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
    row.append(this.go, button('Delete the saved state', () => void this.forget()));
    this.offer.append(title('Continue where you stopped'), this.about, this.again, row);
    this.save = button('Save now', () => void this.keepIt());
    this.said.setAttribute('role', 'status');
    this.keep.append(title('Save this printer'), this.why, this.save, this.said);
    this.offer.className = 'saved';
    this.keep.className = 'saved';
    this.update();
  }

  /** The saved machine, if it can go on here as far as is known and nothing that was written later is lost by it. */
  get next(): Saved | null {
    const s = this.saved;
    return s && !this.later && this.offered(s) ? s : null;
  }

  /** The saved machine, whether or not it can go on. Known at once. */
  get kept(): Saved | null {
    return this.saved;
  }

  /** The saved machine can go on, but its printer wrote to the disk since. It does so all the time. */
  get behind(): boolean {
    return this.saved !== null && this.later && this.offered(this.saved);
  }

  private offered(s: Saved): boolean {
    return !this.outdated && (s.version === null || isPack(this.base));
  }

  /** Leads to the button that saves the machine that runs. */
  focus(): void {
    this.save.focus();
  }

  /** Go on with it. An own image has to be chosen in the panel. */
  resume(): void {
    const { picker, saved, base } = this;
    if (!picker || !saved || !isPack(base)) return;
    this.wanted = true;
    void picker.download(base.offered ? base.version : base, picker.stored()?.version === base.version);
  }

  attach(picker: Picker): void {
    this.picker = picker;
    picker.subscribe((s) => {
      if (s.phase === 'choose') this.wanted = false;
      this.update();
    });
    this.update();
    if (!this.saved) return;
    // Without an answer the machine is offered, and refused later if it does not fit.
    this.compared = this.compare().catch(() => {});
    void this.refresh();
  }

  private async compare(): Promise<void> {
    const { saved } = this;
    if (!saved || await this.machine.build() === saved.build) return;
    const dir = await emulatorOf(saved.build);
    const updated = dir === null && await this.packs.updated();
    if (this.saved !== saved) return;
    this.updated = updated;
    this.emulator = dir;
    this.outdated = dir === null;
    this.update();
  }

  update(): void {
    const s = this.saved;
    this.offer.hidden = s === null || this.picker?.state().phase !== 'choose';
    if (s) {
      const offered = this.offered(s);
      const why = (this.outdated && this.updated) || this.base === 'later' ? ` This page cannot go on with it. ${UPDATED}`
        : this.outdated
        ? ' It cannot go on: a saved state only runs in the emulator that saved it, and that one is no longer here. The disk of the printer does not need it, see below.'
        : this.base === 'gone' ? ' It cannot go on: the files that its disk was made with are no longer here. It stays in this browser until you delete it.'
        : offered ? '' : ' The page is still looking for the files that it was made with. If this stays, reload the page.';
      this.about.textContent = `Saved here on ${dateText(s.at)}: ${what(s)}, ${clock(s.own)} after its power came on.${why}${offered && this.later ? LATER : ''}`;
      this.go.hidden = s.version === null || !offered;
      this.again.hidden = s.version !== null || !offered;
    }
    this.drop.hidden = s === null;
    const p = this.machine.progress();
    this.keep.hidden = !this.machine.shown || this.machine.earlier || p?.done !== true || p.ended !== null;
    this.save.setAttribute('aria-disabled', String(this.busy));
    const why = `Go on from here on your next visit. What you save stays in this browser; a private window forgets it when it closes.${s ? replacesText(s) : ''}`;
    if (this.why.textContent !== why) this.why.textContent = why;
  }

  /** Read again what is stored. The machine can be gone together with its disk. */
  async refresh(): Promise<void> {
    this.reread();
    if (!this.saved) return;
    const note = await keptState();
    if (!note) this.write(null);
    await this.compared;
    const disk = note?.disk;
    const now = disk ? (await storedDisks()).find((d) => d.id === disk.id) : undefined;
    const { saved } = this;
    if (!saved) return;
    // Without a note of the recipe the stored disk tells it, and else the one on offer is tried.
    const recipe = saved.recipe ?? (now ? now.recipe : saved.version && offeredRecipe(saved.version));
    this.base = await this.packs.find({ id: disk?.id ?? '', version: saved.version, recipe });
    this.later = disk !== null && disk !== undefined && now !== undefined && writtenAfter(now, disk.moment);
    this.update();
  }

  /** Another tab can have saved one, or deleted it. */
  private reread(): void {
    const s = readSaved(this.store);
    if (JSON.stringify(s) === JSON.stringify(this.saved)) return;
    this.show(s);
    if (s) this.compared = this.compare().catch(() => {});
  }

  private async forget(): Promise<void> {
    this.write(null);
    await Promise.all([dropState(), dropPlastic()]);
    this.machine.dropSaved();
  }

  private write(s: Saved | null): void {
    if (s) this.store.setItem(KEY, JSON.stringify(s));
    else this.store.removeItem(KEY);
    this.show(s);
  }

  private show(s: Saved | null): void {
    this.saved = s;
    this.outdated = this.updated = this.later = false;
    this.emulator = null;
    this.base = 'unread';
    this.update();
  }

  private async keepIt(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.said.textContent = 'Saving. The printer stands still for a moment.';
    this.update();
    try {
      const p = this.picker?.state();
      const about = { version: p?.phase === 'ready' ? p.version : null, build: await this.machine.build(), recipe: this.machine.disk?.recipe ?? null };
      const note = (as: { bytes: number; own: number }) => this.write({ ...about, ...as, at: Date.now() });
      // A page that closes while the print is stored must not leave the note of the state before.
      const as = await this.machine.save(note);
      note(as);
      const { bytes, own } = as;
      this.said.textContent = `Saved at ${clock(own)} of its own clock. It takes ${megabytes(bytes)} in this browser. Your next visit can continue from here.`;
    } catch (err) {
      this.said.textContent = notSaved(err);
    } finally {
      this.busy = false;
      this.update();
    }
  }
}
