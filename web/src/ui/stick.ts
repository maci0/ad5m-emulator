// The visitor's USB stick and the printer's USB port. What the visitor wants,
// in the port or not, is kept with the files; this brings the port of the
// machine to it, one step after another. Files change only while the stick is
// out, as with a real one: it is taken out for the change and put back.
// A machine on this computer may hold a stick that this page did not put in;
// its port tells.
// SPDX-License-Identifier: GPL-2.0-or-later

import { stickContent, type StickContent, type StickRules } from '../disk/stick-content';
import { StickStore } from '../disk/stick-store';
import type { StickFile, UsbImage } from '../disk/usb-stick';
import type { TwinCommand, TwinSnapshot } from '../twin/backend';
import { button } from './controls';
import { filesOf } from './dropped';

/** The part of a machine that takes a stick. */
export interface UsbPort {
  plugUsb(image: UsbImage): Promise<void>;
  /** Settles when nothing reads the image any more. */
  unplugUsb(): Promise<void>;
  /** Only where others can use the port too: calls `fn` with whether a stick is in it, now if known and at each change. */
  onUsb?(fn: (plugged: boolean) => void): () => void;
  /** Where it can be told: the printer has used the stick within the last `ms`. */
  usbUsed?(ms: number): boolean;
  send(cmd: TwinCommand): void;
  /** For the printer's own clock, which can run much slower than ours. */
  snapshot?(): Pick<TwinSnapshot, 'vtimeNs'> | null;
  /** This emulator can switch the printer off and on. Known once it runs. */
  readonly canRestart: boolean;
}

/** What the page knows about the next or present machine. */
export interface PrinterRules extends StickRules {
  /** It prints now, or gets ready to. */
  printing: boolean;
  /** It has the official firmware, which copies a file before it prints. */
  official: boolean;
}

export interface Question { text: string; yes: string; no: string; answer(yes: boolean): void }

const FORGE_X = 'https://github.com/DrA1ex/ff5m/releases';
const NAMES = 3;
const BEFORE = 'The stick in the port was there before the page opened: from --usb, or from another page.';
const MEANWHILE = 'The stick in the port was put in from another page or the instruments.';
/** The printer counts as busy with the stick for this long. */
const BUSY_MS = 2000;
/** Out for at least this long, so that several changes count as one, and on the printer's clock too, so that it notices. */
const OUT_MS = 1000;
/** Of ours at most: the clock of a paused printer stands still. */
const OUT_LIMIT_MS = 10_000;
const POLL_MS = 100;

interface Place { toggle: HTMLButtonElement; text: HTMLElement; question: HTMLElement }

export class StickControl {
  /** For the controls beside the printer. */
  readonly tools: readonly [toggle: HTMLElement, files: HTMLElement, restart: HTMLElement, text: HTMLElement, question: HTMLElement];
  /** For the panel in which the machine is chosen. */
  readonly choice: HTMLElement;
  /** Null until it is read from the browser. */
  store: StickStore | null = null;
  /** The visitor wants to see the files. */
  onFiles: (() => void) | null = null;
  /** Something has changed that a view of the stick shows. */
  onChange: (() => void) | null = null;
  /** There is a question, which the visitor may not see. */
  onQuestion: (() => void) | null = null;
  question: Question | null = null;
  private readonly restart: HTMLButtonElement;
  private readonly places: readonly Place[];
  private readonly opened: Promise<StickStore>;
  /** The machine that is shown. */
  private shown: UsbPort | null = null;
  /** The machine that runs, from its power on. */
  private port: UsbPort | null = null;
  /** The machine that has the stick of this page in its port. */
  private holder: UsbPort | null = null;
  /** Whether any stick is in the port; null where the port does not tell or not yet. */
  private there: boolean | null = null;
  /** Said at first sight of a stick that is not from here. */
  private foreign: string | null = null;
  private deaf: (() => void) | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private busy = 0;
  private back: ReturnType<typeof setTimeout> | null = null;
  private notice = '';

  constructor(private readonly rules: () => PrinterRules, open: () => Promise<StickStore> = StickStore.open) {
    const place = (): Place => {
      const text = document.createElement('span');
      text.className = 'why';
      text.setAttribute('role', 'status');
      const question = document.createElement('div');
      question.className = 'question';
      question.hidden = true;
      return { toggle: button('USB stick in', () => void this.toggle(), false), text, question };
    };
    const [beside, before] = [place(), place()];
    this.places = [beside, before];
    const files = () => button('Files on the stick', () => this.onFiles?.());
    this.restart = button('Restart the printer', () => this.shown?.send({ op: 'reset' }));
    this.tools = [beside.toggle, files(), this.restart, beside.text, beside.question];
    this.choice = document.createElement('fieldset');
    this.choice.className = 'stick';
    const legend = document.createElement('legend');
    legend.textContent = 'USB stick';
    const note = document.createElement('p');
    note.append(
      'Your own stick for the printer\'s USB port, with files to print or an update package. The printer looks for updates only while it starts. Another firmware: ',
      Object.assign(document.createElement('a'), { href: FORGE_X, rel: 'noreferrer', textContent: 'releases of Forge-X' }), '.',
    );
    this.choice.append(legend, note, before.toggle, files(), before.text, before.question);
    this.opened = open();
    void this.opened.then((s) => {
      this.store = s;
      this.settle(0);
    });
    this.use(null);
  }

  /** The page shows a machine with a port. */
  get usable(): boolean {
    return this.shown !== null;
  }

  /** The panel in which the machine is chosen shows the stick. */
  get ready(): boolean {
    return this.choice.checkVisibility();
  }

  /** Whether a stick is in the port, or will be in that of the next machine. */
  get plugged(): boolean {
    return this.foreign !== null || this.store?.plugged === true;
  }

  /** What to know about the stick now. */
  get text(): string {
    const parts = [this.notice];
    if (this.foreign !== null) parts.push(this.foreign);
    else if (this.store) parts.push(describe(this.store, this.rules()).text);
    return parts.filter((t) => t !== '').join(' ');
  }

  /** The machine that is shown, or null when it has no port to use. */
  use(port: UsbPort | null): void {
    if (port !== this.shown) {
      this.shown = port;
      this.take(port);
    }
    for (const e of [...this.tools.slice(0, 2), this.tools[3]]) e!.hidden = port === null;
    this.restart.hidden = !port?.canRestart;
    this.draw();
  }

  /** A machine has just been switched on. Its firmware looks at the stick a few seconds later. */
  started(port: UsbPort): void {
    this.take(port);
    if (port === this.shown) this.restart.hidden = !port.canRestart;
  }

  /** The machine that was started is gone, shown or not. */
  ended(): void {
    this.take(null);
  }

  private take(port: UsbPort | null): void {
    if (port === this.port) return this.settle(0);
    this.deaf?.();
    this.deaf = this.there = this.foreign = null;
    this.port = port;
    this.holder = null;
    this.deaf = port?.onUsb?.((plugged) => {
      const first = this.there === null;
      this.there = plugged;
      this.follow(first ? BEFORE : MEANWHILE);
    }) ?? null;
    this.settle(0);
  }

  /** Take the stick out or put it in. `careful`: ask before a print could end. */
  async toggle(careful = false): Promise<void> {
    const store = await this.opened;
    if (!this.plugged) return this.plug();
    if (careful && this.printsFrom() && !await this.ask('The printer is printing, perhaps from the stick. Take it out?', 'Take it out', 'Leave it in')) return;
    this.notice = '';
    if (this.foreign !== null) return void await this.pullForeign();
    store.setPlugged(false);
    this.settle(0);
  }

  /** Put it in, in the place of one that is not from here if the visitor agrees. */
  async plug(): Promise<void> {
    const store = await this.opened;
    this.notice = '';
    if (this.foreign !== null) {
      if (!await this.ask('Another stick is in the port, which this page did not put in. Take it out and put yours in?', 'Put mine in', 'Leave it')) return;
      await this.pullForeign();
      if (this.foreign !== null) return;
    }
    store.setPlugged(true);
    this.settle(0);
  }

  /** Files from a drop. Call it in the event: the list is gone after it. */
  async drop(list: DataTransfer, folder: string | null = null): Promise<void> {
    const files = await filesOf(list);
    if (folder === null) await this.bring(files);
    else await this.add(files, folder);
  }

  /** Files on the stick and the stick into the port. */
  async bring(files: readonly StickFile[]): Promise<void> {
    if (await this.add(unpacked(files), '')) await this.plug();
  }

  /** Files from the visitor into a folder of the stick. Whether they are on it. */
  async add(files: readonly StickFile[], folder: string): Promise<boolean> {
    const only = files.length === 1 ? files[0] : undefined;
    if (!only && files.length === 0) return false;
    if (only && /\.img$/i.test(only.name) && only.data.size > 0 && only.data.size % 512 === 0 &&
      await this.ask(`Use ${only.name} as the whole stick, in place of your files? They come back when you take the image away.`, 'As the whole stick', 'As a file on it')) {
      return this.change((s) => s.setImage({ name: only.name, data: only.data }));
    }
    const image = (await this.opened).image;
    if (image && !await this.ask(`The stick is ${image.name} now. Go back to your own files and add ${only ? only.name : `these ${files.length} files`}?`, 'Go back and add', 'Cancel')) return false;
    return this.change(async (s) => {
      if (s.image) await s.setImage(null);
      await s.add(files, folder);
    });
  }

  /** Alter the files. The stick is out of the port meanwhile. Whether it was done. */
  async change(work: (store: StickStore) => Promise<unknown>): Promise<boolean> {
    const store = await this.opened;
    if (this.holder && store.plugged) {
      const why = this.holder.usbUsed?.(BUSY_MS) ? 'The printer is using the stick right now.' : this.printsFrom() ? 'The printer is printing, perhaps from the stick.' : null;
      if (why && !await this.ask(`${why} Take it out for the change?`, 'Take it out', 'Cancel')) return false;
    }
    return this.turn(async () => {
      const { holder } = this;
      if (holder) {
        await holder.unplugUsb();
        this.holder = null;
      }
      this.notice = '';
      let done = true;
      try {
        await work(store);
        if ((holder || this.back !== null) && store.plugged) this.notice = 'The stick was out of the port for the change and goes back in.';
      } catch (e) {
        this.notice = message(e);
        done = false;
      }
      // Also when it was taken out for an earlier change.
      this.settle(holder || this.back !== null ? OUT_MS : 0);
      return done;
    }, false);
  }

  /** One question at a time; a newer one takes the place of an older one. */
  ask(text: string, yes: string, no: string): Promise<boolean> {
    this.question?.answer(false);
    return new Promise((resolve) => {
      this.question = {
        text, yes, no,
        answer: (ok) => {
          this.question = null;
          this.draw();
          resolve(ok);
        },
      };
      this.draw();
      this.onQuestion?.();
    });
  }

  private printsFrom(): boolean {
    const { printing, official } = this.rules();
    return printing && !official;
  }

  private pullForeign(): Promise<unknown> {
    return this.turn(async () => {
      if (!this.port) return;
      await this.port.unplugUsb();
      this.foreign = null;
    }, undefined);
  }

  /** Bring the port to what the visitor wants after `ms`. */
  private settle(ms: number): void {
    if (this.back !== null) clearTimeout(this.back);
    this.back = null;
    this.draw();
    if (ms > 0) {
      const { port } = this;
      const clock = () => Number((port?.snapshot?.()?.vtimeNs ?? 0n) / 1_000_000n);
      const [from, late] = [clock(), performance.now() + OUT_LIMIT_MS];
      const look = () => {
        if (port?.snapshot && port === this.port && clock() - from < ms && performance.now() < late) this.back = setTimeout(look, POLL_MS);
        else this.settle(0);
      };
      this.back = setTimeout(look, ms);
      return;
    }
    void this.turn(async () => {
      const { port, store } = this;
      // A change is on its way, which settles it.
      if (!port || !store || this.back !== null) return;
      if (!store.plugged) {
        if (this.holder) await port.unplugUsb();
        this.holder = null;
        return;
      }
      if (this.holder || this.foreign !== null || (port.onUsb && this.there !== false)) return;
      const refused = refusal(port, describe(store, this.rules()).update);
      try {
        if (refused) throw new Error(refused);
        await port.plugUsb(store.usb());
        this.holder = this.port === port ? port : null;
        if (this.notice !== '' && !this.notice.startsWith('The stick was')) return;
        this.notice = '';
      } catch (e) {
        if (this.port !== port) return;
        store.setPlugged(false);
        throw e;
      }
    }, undefined);
  }

  /** One step at a time; a failure is shown. */
  private turn<T>(work: () => Promise<T>, failed: T): Promise<T> {
    this.busy++;
    const mine = this.queue.then(work).catch((e: unknown) => {
      this.notice = message(e);
      return failed;
    }).finally(() => {
      this.busy--;
      this.follow(MEANWHILE);
      this.draw();
    });
    this.queue = mine;
    return mine;
  }

  /** What the port tells. A change made here is no news. */
  private follow(text: string): void {
    if (this.busy > 0) return;
    if (this.there === false) {
      this.foreign = null;
      // Taken out somewhere else.
      if (this.holder && this.back === null) {
        this.holder = null;
        this.store?.setPlugged(false);
      } else if (this.port && !this.holder && this.store?.plugged) this.settle(this.back === null ? 0 : OUT_MS);
    }
    if (this.there && !this.holder && this.foreign === null) {
      this.foreign = text;
      // Else it would go in by itself as soon as the other one is out.
      this.store?.setPlugged(false);
    }
    this.draw();
  }

  private draw(): void {
    const { text, question } = this;
    for (const p of this.places) {
      p.toggle.setAttribute('aria-pressed', String(this.plugged));
      if (p.text.textContent !== text) p.text.textContent = text;
      showQuestion(p.question, question);
    }
    this.onChange?.();
  }
}

const asked = new WeakMap<HTMLElement, Question>();

/** Puts the question into `box`, or hides it. */
export function showQuestion(box: HTMLElement, q: Question | null): void {
  box.hidden = q === null;
  if (q === null) {
    asked.delete(box);
    box.replaceChildren();
    return;
  }
  if (asked.get(box) === q) return;
  asked.set(box, q);
  const text = document.createElement('p');
  text.textContent = q.text;
  box.replaceChildren(text, button(q.yes, () => q.answer(true)), button(q.no, () => q.answer(false)));
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Why a stick with an `update` does not go into this machine, or null. */
export function refusal(port: Pick<UsbPort, 'canRestart'>, update: boolean): string | null {
  return update && !port.canRestart
    ? 'This version of the emulator cannot finish an update, because it cannot restart the printer. The stick stays out.' : null;
}

/** What is on the stick, and what the printer does with it. */
export function describe(store: Pick<StickStore, 'entries' | 'image'>, rules: StickRules): Pick<StickContent, 'text' | 'update'> {
  if (store.image) return { update: false, text: `The stick is ${store.image.name}. What the printer writes to it does not change your file.` };
  const files = store.entries.filter((e) => !e.folder).sort((a, b) => b.modified - a.modified);
  if (files.length === 0) return { update: false, text: 'The stick is empty.' };
  const { text, update } = stickContent(files.map((e) => e.path), rules);
  const more = files.length > NAMES ? ` and ${files.length - NAMES} more` : '';
  return { update, text: `On the stick: ${files.slice(0, NAMES).map((e) => e.path).join(', ')}${more}. ${text}` };
}

/** An update that is unpacked in one folder: the printer wants its files at the top of the stick. */
export function unpacked(files: readonly StickFile[]): readonly StickFile[] {
  const top = `${files[0]?.name.split('/')[0] ?? ''}/`;
  if (!files.every((f) => f.name.startsWith(top))) return files;
  const inside = files.map((f) => ({ ...f, name: f.name.slice(top.length) }));
  return stickContent(inside.map((f) => f.name), { forgeX: true, startedOnce: true }).atStart ? inside : files;
}
