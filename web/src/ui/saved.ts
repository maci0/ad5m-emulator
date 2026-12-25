// "Continue where you stopped": what the page remembers about the machine that
// vm/state-store.ts keeps, and the two parts of the start panel that use it.
// SPDX-License-Identifier: GPL-2.0-or-later

import { machineDirs, offeredRecipe, successorOf } from '../disk/published';
import type { Picker } from '../disk/source-state';
import { DiskInUse, diskInUse, storedDisks, writtenAfter } from '../vm/disk-store';
import { type About, dropState, keptState, onStateChange, readAbout, StateFull, stateKey, type StateNote, StorageRefused } from '../vm/state-store';
import { StickIn } from '../vm/machine';
import { button, clock, sentence } from './controls';
import { dateText, firmwareName, megabytes, UPDATED } from './disks';
import type { BrowserMachine } from './machine';
import { dropPlastic } from './plastic-store';
import { type Base, isPack, PackFinder } from './printers';

/**
 * A copy of what the state's own note says. It is known at once, and earlier versions of this page have nothing else.
 * Other projects can share the origin (github.io), so the name is specific, and the room can be taken.
 */
const KEY = 'ad5m-emulator-saved';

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

/**
 * What the visitor reads when a save failed. The machine has gone on by then. `forgeX`: it may be on the disk. It prints
 * from the stick, and a print that lost it cannot go on; the official firmware copies the file first.
 */
export function notSaved(err: unknown, forgeX = false): string {
  if (err instanceof StickIn && forgeX) return 'The printer was not saved: a USB stick is in. If Forge-X prints from it now, wait for the end of the print, which is lost without the stick. Else take the stick out, then save.';
  if (err instanceof StorageRefused || err instanceof StateFull) return `The printer was not saved, but it goes on running. ${err.message}`;
  return sentence(`The printer was not saved: ${err instanceof Error ? err.message : String(err)}`);
}

export function readSaved(store: Store = pageStore()): About | null {
  try {
    return readAbout(JSON.parse(store.getItem(KEY) ?? 'null'));
  } catch {
    // Damaged, or this window may not store anything.
    return null;
  }
}

function copySaved(store: Store, s: About | null): void {
  try {
    // Earlier versions of this page want a size and do not show it.
    if (s) store.setItem(KEY, JSON.stringify({ ...s, bytes: 0 }));
    else store.removeItem(KEY);
  } catch {
    // No room. An older one would tell of a state that is not there any more.
    store.removeItem(KEY);
  }
}

const what = (s: About) => (s.version === null ? 'a printer with your own image' : `a printer with firmware ${firmwareName(s.version, s.software)}`);

/** Only one is kept. */
export const replacesText = (s: About): string => ` A new save replaces the one of ${dateText(s.at)}: ${what(s)}, ${clock(s.own)} after its power came on.`;

const HELD = ' Nothing was started yet: this has changed in another tab since the page read it.';
const GONE = 'The saved state is no longer here. It was deleted in another tab, or with the data that this browser kept for the page.';
const AGAIN = 'Reload the page to try again.';
const LATER = ' The printer has run since and changed its disk. To continue here takes the disk back to the moment of the save: what was written or installed after it is lost. To keep that, start the printer below instead.';
const EARLIER = ' The saved state goes on in the emulator of the earlier release that saved it. A new start of the printer takes the present one.';
const REPLACED = ' The saved state goes on in the emulator of an earlier release, which replaces the one that saved it. A new start of the printer takes the present one.';
const UNOPENED = ' The emulator that replaces the one that saved it could not open it. It was not changed.';

export class SavedView {
  /** Above the picker: the way back into the saved machine. */
  readonly offer = document.createElement('section');
  /** Below the start: saves the machine that runs. */
  readonly keep = document.createElement('section');
  private readonly away = button('Delete the saved state', () => void this.forget());
  /** For the notice that the browser is full. */
  readonly drop = button('Delete the saved state', () => void this.forget());
  /** A click started nothing, because another tab changed what is stored. */
  onHeld: (() => void) | null = null;
  /** The next disk is for the saved machine. */
  wanted = false;
  private saved: About | null;
  /** The browser could not read what is stored. */
  private unread = false;
  /** One is stored that an earlier version of this page could not note the words of, and then called not saved. */
  private nameless = false;
  /** This site no longer has the emulator that the saved machine ran in. */
  private outdated = false;
  /** Because the page is older than the site. */
  private updated = false;
  /** Directory of the emulator that it goes on in, if that is not the one of the page. */
  emulator: string | null = null;
  /** Directory of the emulator that saved it, if it goes on in one that replaces that. */
  savedBy: string | null = null;
  /** What its disk was made from. */
  private base: Base = 'unread';
  /** Hash of that disk, if it is a stored one. */
  private disk: string | null = null;
  /** The printer wrote to its disk after the save. */
  private later = false;
  /** Settles when it is known whether this site has the emulator of the saved machine. */
  private compared: Promise<void> = Promise.resolve();
  /** The last click started nothing, because what it says here had changed. */
  private held = '';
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
    this.go = button('Continue', () => void this.resume());
    this.go.className = 'go';
    const file = document.createElement('input');
    file.type = 'file';
    file.className = 'go';
    file.addEventListener('change', () => {
      const f = file.files?.[0];
      file.value = '';
      if (!f) return;
      void this.unchanged().then((ok) => {
        if (!ok) return;
        this.wanted = true;
        void this.picker?.openImage(f);
      });
    });
    this.again.append('Choose the same image again', file);
    const row = document.createElement('div');
    row.className = 'buttons';
    row.append(this.go, this.away);
    this.offer.append(title('Continue where you stopped'), this.about, this.again, row);
    this.save = button('Save now', () => void this.keepIt());
    this.said.setAttribute('role', 'status');
    this.keep.append(title('Save this printer'), this.why, this.save, this.said);
    this.offer.className = 'saved';
    this.keep.className = 'saved';
    // After each save and deletion, those of this page too.
    onStateChange(() => void this.refresh());
    this.update();
  }

  /** An emulator that replaces the one of the saved machine could not open it on this page, so it goes on in its own. */
  get unopened(): boolean {
    return this.machine.unopened !== null && this.savedBy === null && this.saved !== null && this.offered(this.saved);
  }

  /** The saved machine, if it can go on here as far as is known and nothing that was written later is lost by it. */
  get next(): About | null {
    const s = this.saved;
    return s && !this.later && this.offered(s) ? s : null;
  }

  /** The saved machine, whether or not it can go on. Known at once, as far as the copy has it. */
  get kept(): About | null {
    return this.saved;
  }

  /** The saved machine can go on, but its printer wrote to the disk since. It does so all the time. */
  get behind(): boolean {
    return this.saved !== null && this.later && this.offered(this.saved);
  }

  private offered(s: About): boolean {
    return !this.unread && !this.outdated && (s.version === null || isPack(this.base));
  }

  /** Leads to the button that saves the machine that runs. */
  focus(): void {
    this.save.focus();
  }

  /** Go on with it. An own image has to be chosen in the panel. */
  async resume(): Promise<void> {
    if (!isPack(this.base) || !await this.unchanged()) return;
    const { picker, base } = this;
    if (!picker || !isPack(base)) return;
    this.wanted = true;
    void picker.download(base.offered ? base.version : base, picker.stored()?.version === base.version);
  }

  /**
   * Looks again before the disk is taken back: another tab may have used the printer, saved one or deleted it since the
   * visitor read about it here. If so, nothing starts and the text says so.
   */
  private async unchanged(): Promise<boolean> {
    const { saved, later } = this;
    this.held = '';
    await this.refresh();
    // The text says why.
    if (this.picker?.state().phase !== 'choose' || (this.saved && !this.offered(this.saved))) return false;
    if (this.saved !== null && JSON.stringify(this.saved) === JSON.stringify(saved) && this.later === later) {
      if (this.disk === null || !await diskInUse(this.disk)) return this.picker.state().phase === 'choose';
      this.held = ` ${new DiskInUse().message}`;
    } else {
      this.held = HELD;
      this.onHeld?.();
    }
    this.update();
    return false;
  }

  attach(picker: Picker): void {
    this.picker = picker;
    picker.subscribe((s) => {
      if (s.phase === 'choose') this.wanted = false;
      this.update();
    });
    this.update();
    // Without an answer the machine is offered, and refused later if it does not fit.
    this.compared = this.compare().catch(() => {});
    void this.refresh();
  }

  private async compare(): Promise<void> {
    const { saved } = this;
    if (!saved || await this.machine.build() === saved.build) return;
    const own = await emulatorOf(saved.build);
    const next = own === null || own === this.machine.unopened ? null : await successorOf(own);
    const dir = next ?? own;
    const present = next !== null && await stateKey(`${next}qemu-system-arm.js`, []) === await this.machine.build();
    const updated = dir === null && await this.packs.updated();
    if (this.saved !== saved) return;
    this.updated = updated;
    this.emulator = present ? null : dir;
    this.savedBy = next === null ? null : own;
    this.outdated = dir === null;
    this.update();
  }

  update(): void {
    const s = this.saved;
    if (this.savedBy !== null && this.savedBy === this.machine.unopened) {
      this.emulator = this.savedBy;
      this.savedBy = null;
    }
    this.offer.hidden = (s === null && !this.unread && !this.nameless && this.held === '') || this.picker?.state().phase !== 'choose';
    if (!s) {
      this.about.textContent = this.nameless
        ? 'This browser has a saved state of which an earlier version of this page could not note what it is. The page cannot go on with it. It takes up room until you delete it or save a printer again.'
        : !this.unread ? GONE
        : `This browser could not tell whether it has a saved state. ${AGAIN}`;
      this.go.hidden = this.again.hidden = true;
    } else {
      const offered = this.offered(s);
      const why = this.unread ? ` This browser could not read it now. ${AGAIN}`
        : (this.outdated && this.updated) || this.base === 'later' ? ` This page cannot go on with it. ${UPDATED}`
        : this.outdated
        ? ' It cannot go on: a saved state only runs in the emulator that saved it, and that one is no longer here. The disk of the printer does not need it, see below.'
        : this.base === 'gone' ? ' It cannot go on: the files that its disk was made with are no longer here. It stays in this browser until you delete it.'
        : offered ? '' : ' The page is still looking for the files that it was made with. If this stays, reload the page.';
      this.about.textContent = `Saved here on ${dateText(s.at)}: ${what(s)}, ${clock(s.own)} after its power came on.${why}${offered && this.unopened ? UNOPENED : ''}${!offered || this.emulator === null ? '' : this.savedBy === null ? EARLIER : REPLACED}${offered && this.later ? LATER : ''}${this.held}`;
      this.go.hidden = s.version === null || !offered;
      this.again.hidden = s.version !== null || !offered;
    }
    this.away.hidden = this.drop.hidden = s === null && !this.unread && !this.nameless;
    const p = this.machine.progress();
    this.keep.hidden = !this.machine.shown || this.machine.earlier || p?.done !== true || p.stands !== null || p.ended !== null;
    this.save.setAttribute('aria-disabled', String(this.busy));
    const why = `Go on from here on your next visit. What you save stays in this browser; a private window forgets it when it closes. It contains the printer\'s keys and its random state, so leave it only to people who may have them.${s ? replacesText(s) : ''}`;
    if (this.why.textContent !== why) this.why.textContent = why;
  }

  /** Read again what is stored. The machine can be gone together with its disk, and another tab can have saved one. */
  async refresh(): Promise<void> {
    let note: StateNote | null;
    try {
      note = await keptState();
    } catch (e) {
      // It may be there at the next look. A window that stores nothing has none.
      this.unread = this.saved !== null || !(e instanceof StorageRefused);
      return this.update();
    }
    this.unread = false;
    const now = note && (note.about ?? readSaved(this.store));
    if (JSON.stringify(now) !== JSON.stringify(this.saved)) {
      this.show(now);
      this.compared = this.compare().catch(() => {});
    }
    if (!note || note.about) copySaved(this.store, now);
    this.nameless = note !== null && now === null;
    await this.compared;
    const disk = note?.disk;
    this.disk = disk?.id ?? null;
    const used = disk ? (await storedDisks()).find((d) => d.id === disk.id) : undefined;
    const { saved } = this;
    if (!saved) return this.update();
    // Without a note of the recipe the stored disk tells it, and else the one on offer is tried.
    const recipe = saved.recipe ?? (used ? used.recipe : saved.version && offeredRecipe(saved.version));
    this.base = await this.packs.find({ id: disk?.id ?? '', version: saved.version, recipe });
    this.later = disk !== null && disk !== undefined && used !== undefined && writtenAfter(used, disk.moment);
    this.update();
  }

  private async forget(): Promise<void> {
    this.show(null);
    copySaved(this.store, null);
    await Promise.all([dropState(), dropPlastic()]);
    this.machine.dropSaved();
  }

  private show(s: About | null): void {
    this.saved = s;
    this.held = '';
    this.unread = this.nameless = this.outdated = this.updated = this.later = false;
    this.emulator = this.savedBy = null;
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
      const { bytes, about } = await this.machine.save({ version: p?.phase === 'ready' ? p.version : null, build: await this.machine.build(), recipe: this.machine.disk?.recipe ?? null });
      this.said.textContent = `Saved at ${clock(about.own)} of its own clock. It takes ${megabytes(bytes)} in this browser. Your next visit can continue from here.`;
    } catch (err) {
      this.said.textContent = notSaved(err, this.machine.disk?.forgeX !== null);
    } finally {
      this.busy = false;
      this.update();
    }
  }
}
