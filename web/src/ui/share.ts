// A link to the state of the machine: the button that makes it, and the way
// in for a visitor who opens one. The browser of the visitor repeats the run
// from power on; the digest tells whether it ended in the same state.
// SPDX-License-Identifier: GPL-2.0-or-later

import { machineIn, offeredRecipe, packDirOf, pinsOf, PUBLIC_PAGE, type PublishedPacks, successorOf } from '../disk/published';
import type { FirmwareRef, Picker } from '../disk/source-state';
import { isComing } from '../fetch-bytes';
import { isLoopback } from '../twin/native-page';
import { BadLink, decodeLink, encodeLink, isShared, MAX_LINK, type SharedMachine, tooMuch } from '../twin/share-link';
import type { Obstacle } from '../twin/wasm-backend';
import { powerOnOf } from '../vm/power-on';
import type { Note } from './alerts';
import { button, clock } from './controls';
import type { BrowserMachine, Repeat, SharedRun } from './machine';

const WHY: Record<Obstacle, string> = {
  disk: 'its disk was written to in an earlier run. A link repeats a run from the factory state. Reset the printer to that first, then what you do from there on can be shared',
  stick: 'a USB stick was plugged in, and a link cannot carry its files',
  restart: 'it was restarted with another kernel or controller firmware than it had at power on',
  camera: 'its software has read the chamber camera, and a link cannot carry the pictures',
};
const NOT_YET = 'the emulator still repeats the run of another link';

/** How far the run of a link is, or how it ended. */
export const runText = (r: Repeat, time = true): string =>
  r.same === null ? `Repeating the run of the link${time ? `: ${clock(r.at)} of ${clock(r.until)}` : ''}. The printer takes no input until it is done.`
    : r.same ? 'This is exactly the state of the link: memory, processors and devices were compared.'
      : 'This is not the state of the link. The run came out differently on this computer, so what you see may differ from what was shared.';

/** Why this machine has no link, as the end of a sentence, or null. */
export function noLink(machine: Pick<BrowserMachine, 'own' | 'run' | 'repeat' | 'progress'>): string | null {
  if (machine.own) return 'it runs from your own image, which a link cannot carry';
  if (machine.repeat()?.same === null) return NOT_YET;
  const history = machine.run?.history() ?? [];
  if (typeof history === 'string') return WHY[history];
  return tooMuch(history, BigInt(Math.floor((machine.progress()?.own?.time ?? 0) * 1000)) * 1_000_000n);
}

/** Name of the emulator in a link: that of its directory on the site, or of its content where that has none. */
export async function machineName(dir: string, machine: Pick<BrowserMachine, 'build'>): Promise<string> {
  return machineIn(dir) ?? (await machine.build()).slice(0, 12);
}

/** Whether this site has the file. The answer for a missing one can be a page. */
export async function has(url: string): Promise<boolean> {
  const res = await fetch(url, { method: 'HEAD' });
  if (res.status === 404) return false;
  // The start of the printer waits for it.
  if (isComing(res, url)) return true;
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return !res.headers.get('content-type')?.startsWith('text/html');
}

/**
 * The page that a link should lead to, without a fragment. Others cannot
 * reach a page on this computer, so the public page is named if it has the
 * machine and the disk.
 */
export async function pageOf(m: SharedMachine, here: Pick<Location, 'hostname' | 'origin' | 'pathname' | 'search'>, there: (url: string) => Promise<boolean> = has):
Promise<{ page: string; reach: 'all' | 'here' | 'unknown' }> {
  const page = here.origin + here.pathname + here.search;
  if (!isLoopback(here.hostname)) return { page, reach: 'all' };
  try {
    const files = [`machine-${m.machine}/qemu-system-arm.js`, `${packDirOf(m.version, m.recipe)}recipe.json`];
    const all = await Promise.all(files.map((f) => there(PUBLIC_PAGE + f)));
    return all.every(Boolean) ? { page: PUBLIC_PAGE, reach: 'all' } : { page, reach: 'here' };
  } catch {
    return { page, reach: 'unknown' };
  }
}

const REACH = {
  all: '',
  here: ' It works only on this computer: the public page does not have the emulator or the firmware that it needs.',
  unknown: ' It works only on this computer: the public page could not be reached to see whether it has the emulator and the firmware that it needs.',
};

/**
 * The machine and the disk of a link on this site, or why they cannot be had. `own` is the name of the page's emulator
 * in `dir`. An emulator that the list declares as the successor of the link's one takes its place, if the site has it.
 */
export async function findRun(m: SharedMachine, own: string, dir: string, there: (url: string) => Promise<boolean> = has, list?: PublishedPacks):
Promise<{ run: SharedRun; firmware: FirmwareRef } | { refused: string }> {
  // The names are hex digits and numbers, see share-link.ts.
  const next = await successorOf(`machine-${m.machine}/`, list);
  const name = next !== null && (machineIn(next) === own || await there(`${next}qemu-system-arm.js`)) ? machineIn(next)! : m.machine;
  const mine = name === own;
  const run = { ...m, dir: mine ? dir : `machine-${name}/`, current: mine && offeredRecipe(m.version) === m.recipe };
  const recipeUrl = `${packDirOf(m.version, m.recipe)}recipe.json`;
  if (!mine && !await there(`${run.dir}qemu-system-arm.js`)) return { refused: 'This link belongs to a version of the emulator that is not here. Only that one reaches the same state.' };
  const pins = await pinsOf(run.dir, list);
  // Its QEMU would refuse to start, or this page would start it in another way than the link says.
  const asks = m.timed || m.cpuSpeed || m.emmc !== undefined;
  if (asks && !mine && pins === null) return { refused: 'This page does not know the emulator of this link, so the link was made with a newer version of the page. Reload the page to open it.' };
  if (m.timed && !pins?.timed) return { refused: 'This link asks for transfer times of the eMMC that its emulator does not have. The link is damaged.' };
  if (m.cpuSpeed && !pins?.cpuSpeed) return { refused: 'This link asks for the processor speed that its emulator does not have. The link is damaged.' };
  if (m.emmc !== undefined && pins?.emmc !== m.emmc) return { refused: 'This link asks for an eMMC chip that its emulator does not have. The link is damaged.' };
  if (!await there(recipeUrl)) return { refused: `This link belongs to a printer disk with firmware ${m.version} that is no longer here.` };
  return { run, firmware: { version: m.version, recipeUrl } };
}

export interface Place {
  /** Directory of the emulator. */
  dir: string;
  filament: { get(): string; set(hex: string): void };
}

export class ShareView {
  /** In the start panel, above everything else: the machine of the link. */
  readonly offer = document.createElement('section');
  /** In the start panel, for a running machine. */
  readonly make = document.createElement('section');
  /** Among the controls of the printer: the way to `make`. */
  readonly control: HTMLButtonElement;
  /** For a screen reader: that the run is repeated, and how it ended or that it did not. */
  readonly line = document.createElement('p');
  /** The page was opened with a link. */
  readonly opened: boolean;
  /** The next disk is for the machine of the link. */
  private wanted: SharedRun | null = null;
  /** The present machine came with a link. */
  private running: SharedRun | null = null;
  private readonly about = document.createElement('p');
  private readonly go: HTMLButtonElement;
  private readonly copy: HTMLButtonElement;
  private readonly note = document.createElement('p');
  private readonly said = document.createElement('p');
  private readonly field = document.createElement('input');
  private link: { run: SharedRun; firmware: FirmwareRef } | null = null;
  private picker: Picker | null = null;
  private busy = false;
  /** The visitor has read how the run ended. */
  private closed = false;

  constructor(private readonly machine: BrowserMachine, private readonly place: Place, open: () => void, hash = location.hash) {
    this.opened = isShared(hash);
    const title = (text: string) => {
      const h = document.createElement('h3');
      h.textContent = text;
      return h;
    };
    this.offer.className = this.make.className = 'saved';
    this.offer.hidden = !this.opened;
    this.about.textContent = 'Reading the link.';
    this.go = button('Open this printer', () => {
      const { picker, link } = this;
      if (!picker || !link) return;
      this.wanted = link.run;
      void picker.download(link.firmware, picker.stored()?.version === link.run.version);
    });
    this.go.className = 'go';
    this.go.hidden = true;
    this.offer.append(title('A printer from a link'), this.about, this.go);
    this.copy = button('Copy link to this state', () => void this.copyLink());
    this.said.setAttribute('role', 'status');
    this.field.readOnly = this.field.hidden = true;
    this.field.setAttribute('aria-label', 'Link to this state');
    this.make.append(title('Share this printer'), this.note, this.copy, this.field, this.said);
    this.control = button('Share', () => {
      open();
      this.copy.focus();
    });
    this.line.className = 'sr';
    this.line.setAttribute('role', 'status');
    this.update();
    if (this.opened) void this.read(hash);
  }

  attach(picker: Picker): void {
    this.picker = picker;
    picker.subscribe((s) => {
      if (s.phase === 'choose') this.wanted = null;
      this.update();
    });
    this.update();
  }

  /** For BrowserMachine.start(): the run to repeat, if this disk is the one of the link. */
  take(version: string | null): SharedRun | null {
    const run = this.running = version === this.wanted?.version ? this.wanted : null;
    if (run) this.place.filament.set(run.filament);
    this.closed = false;
    return run;
  }

  /** Another printer was chosen while the disk for the machine of the link was loading. */
  leave(): void {
    this.wanted = null;
  }

  /** The disk that is being made, or the present one, is for the machine of the link. */
  get opening(): boolean {
    return this.wanted !== null;
  }

  /** For the picture, once it shows the machine of the link. */
  report(done: () => void): Note | null {
    const r = this.machine.shown && !this.closed ? this.machine.repeat() : null;
    if (!r) return null;
    const close = () => {
      this.closed = true;
      done();
    };
    return { text: runText(r), fault: r.same === false, ...(r.same !== null && { close }) };
  }

  update(): void {
    const { machine, link } = this;
    const phase = this.picker?.state().phase;
    this.go.hidden = link === null || phase !== 'choose';
    this.offer.hidden = !this.opened || machine.progress() !== null;
    const r = machine.repeat();
    const said = r ? runText(r, false) : machine.cut ?? '';
    if (this.line.textContent !== said) this.line.textContent = said;
    this.make.hidden = this.control.hidden = !machine.shown || machine.run === null || machine.progress()?.ended != null;
    if (this.make.hidden) return;
    const why = noLink(machine);
    this.copy.hidden = why !== null;
    this.copy.setAttribute('aria-disabled', String(this.busy));
    this.note.textContent = why !== null ? `There is no ${this.field.hidden ? '' : 'new '}link to this printer: ${why}.`
      : 'The link repeats everything since power on, in any current browser. It holds everything that was typed or touched on the printer, for example a Wi-\u2060Fi password. It also contains the printer\'s keys and its random state, so give it only to people who may have them.';
  }

  private async read(hash: string): Promise<void> {
    this.offer.ariaBusy = 'true';
    try {
      const shared = await decodeLink(hash);
      const found = await findRun(shared, await machineName(this.place.dir, this.machine), this.place.dir);
      if ('refused' in found) this.about.textContent = found.refused;
      else {
        this.link = found;
        const s = Number(shared.until / 1_000_000n) / 1000;
        this.about.textContent = `Someone shared a printer with firmware ${shared.version}, ${clock(s)} after its power came on. ` +
          'This browser goes through the same run to get there. Waiting times are skipped, but a long print takes about as long as it took there. ' +
          'Your own printers in this browser are not touched.';
      }
    } catch (e) {
      this.about.textContent = e instanceof BadLink ? e.message : `The link could not be read: ${e instanceof Error ? e.message : String(e)}`;
    }
    this.offer.ariaBusy = null;
    this.update();
  }

  private async copyLink(): Promise<void> {
    const { machine } = this;
    const { run } = machine;
    const state = this.picker?.state();
    if (this.busy || !run || noLink(machine) !== null) return;
    this.busy = true;
    this.field.hidden = true;
    this.said.textContent = 'Making the link. The printer stands still for a moment.';
    this.update();
    try {
      const version = state?.phase === 'ready' ? state.version : null;
      const recipe = this.running?.recipe ?? machine.disk?.recipe ?? null;
      if (version === null || recipe === null) throw new Error('This page has no name for the disk of this printer.');
      const { at: until, digest } = await run.digest();
      const history = run.history();
      if (typeof history === 'string') throw new Error(`There is no link to this printer: ${WHY[history]}.`);
      const shared: SharedMachine = {
        machine: await machineName(machine.emulator ?? this.place.dir, machine), recipe, version, startTime: Math.floor(run.startTime / 1000) * 1000,
        ...powerOnOf(run),
        // What came in while the digest was sent back belongs to the time after it.
        inputs: history.filter((i) => i.at <= until), until, digest, filament: this.place.filament.get(),
      };
      const hash = await encodeLink(shared);
      const { page, reach } = await pageOf(shared, location);
      const url = page + hash;
      const long = url.length > MAX_LINK ? ' It is long: some programs cut such links.' : '';
      this.field.value = url;
      this.field.hidden = false;
      const copied = await navigator.clipboard.writeText(url).then(() => true, () => false);
      if (!copied) this.field.select();
      this.said.textContent = `${copied ? 'The link is copied.' : 'The browser did not let the page copy the link. Copy it from the field.'} ` +
        `It leads to ${clock(Number(until / 1_000_000n) / 1000)} after power on.${REACH[reach]}${long}`;
    } catch (e) {
      this.said.textContent = `There is no link. ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      this.busy = false;
      this.update();
    }
  }
}
