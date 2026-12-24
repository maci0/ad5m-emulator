// The visitor's USB stick and the printer's USB port. What the visitor wants,
// in the port or not, is kept with the files; this brings the port of the
// machine to it, one step after another. Files change only while the stick is
// out, as with a real one: it is taken out for the change and put back.
// A machine on this computer may hold a stick that this page did not put in;
// its port tells.
// SPDX-License-Identifier: GPL-2.0-or-later

import { FatError, type FatRead, readFat32 } from '../disk/fat32';
import { examine, isPrint, movesUnhomed, readable, type Shown, wayText } from '../disk/gcode-file';
import { isForgeX, stickContent, type StickContent, type StickRules } from '../disk/stick-content';
import { type Changed, StickStore } from '../disk/stick-store';
import { nameKey, STICK_BYTES, type StickFile, stickName, type UsbImage } from '../disk/usb-stick';
import type { TwinCommand, TwinSnapshot } from '../twin/backend';
import { Ad5mBootStage } from '../twin/layout.gen';
import { button } from './controls';
import { filesOf } from './dropped';

/** The part of a machine that takes a stick. */
export interface UsbPort {
  /** `mark` names the stick for usbMark. */
  plugUsb(image: UsbImage, mark?: string): Promise<void>;
  /**
   * Settles when nothing reads the image any more. `used` gets a reader of the stick as the
   * printer left it, where that is kept; also when the stick is out already, if the port can.
   */
  unplugUsb(used?: (read: FatRead) => Promise<void>): Promise<void>;
  /** Whether it is kept. */
  readonly keepsUsb: boolean;
  /** Only where a stick outlives the page: the mark of the last one. */
  usbMark?(): Promise<string | null>;
  /** Only where others can use the port too: calls `fn` with whether a stick is in it, now if known and at each change. */
  onUsb?(fn: (plugged: boolean) => void): () => void;
  /** Where it can be told: the printer has used the stick within the last `ms`. */
  usbUsed?(ms: number): boolean;
  send(cmd: TwinCommand): void;
  /** For the printer's own clock, which can run much slower than ours. */
  snapshot?(): Pick<TwinSnapshot, 'vtimeNs'> | null;
  /** This emulator can switch the printer off and on. Known once it runs. */
  readonly canRestart: boolean;
  /** Only where the run of a link can be repeated: that goes on, and the port takes nothing. StickControl.started() tells the end. */
  readonly repeats?: boolean;
}

/** What the page knows about the next or present machine. */
export interface PrinterRules extends StickRules {
  /** It prints now, or gets ready to. */
  printing: boolean;
  /** It heats or is not cold yet, as in a print that is paused or about to begin. */
  warm?: boolean;
  /** Its motors turn: a print homes for about 20 s before it heats. */
  moves?: boolean;
  /** The display was touched in the last seconds: a print is copied before anything moves. */
  touched?: boolean;
  /** Whose display it shows, as far as that is known. The official firmware copies a file before it prints. */
  shows: Shown;
  /** The home screen of the official firmware has been on the display since the printer started. */
  home: boolean;
  /** Real firmware is on its way: it loads, or its machine is made. */
  comes: boolean;
  /** This start installs a package, or has: it ends with a message on the display. */
  installs?: boolean;
  /** It goes on from a saved state, so its start is over. */
  restored?: boolean;
}

/** `danger`: a yes deletes something or can end a print. */
export interface Question {
  text: string;
  yes: string;
  no: string;
  danger: boolean;
  /** Whether to restart the printer: of no use once that has happened. */
  restart: boolean;
  answer(yes: boolean): void;
}

/** Reads a stick that a machine in this browser had when it ended. False if there is none. */
export type ReadLeft = (image: UsbImage, mark: string, used: (read: FatRead) => Promise<void>) => Promise<boolean>;

const FORGE_X = 'https://github.com/DrA1ex/ff5m/releases';
const NAMES = 3;
/** As in docs/running.md. */
const FORGE_X_TIME = 'On a fast computer that takes about 5 minutes, and the first start of Forge-X after it 5 to 6.';
const NO_ROOM = 'This browser has too little room for that now: the printer\'s disk grows to about 1 GB, and the install would stop before its end. A private window has less room than a normal one.';
const LATER = 'The stick goes into the port once the official software has started, which Forge-X needs.';
const REPEATS = 'The stick goes into the port once the run of the link is over.';
const BEFORE = 'The stick in the port was there before the page opened: from --usb, or from another page.';
const MEANWHILE = 'The stick in the port was put in from another page or the instruments.';
/** The printer counts as busy with the stick for this long. */
const BUSY_MS = 2000;
/** Out for at least this long, so that several changes count as one, and on the printer's clock too, so that it notices. */
const OUT_MS = 1000;
/** Of ours at most: the clock of a paused printer stands still. */
const OUT_LIMIT_MS = 10_000;
const POLL_MS = 100;
/** A stick that takes longer to go in is said to be on its way. */
const SLOW_MS = 500;

/** Duty of a heater that counts as heating. */
const HEATING = 0.05;
/**
 * A paused print of the official firmware switches the nozzle off and holds the bed, whose heater can stay off for minutes:
 * only the temperature tells it, and it cannot be told from a print that has just ended.
 */
export const isWarm = ({ duty, temp }: Pick<TwinSnapshot, 'duty' | 'temp'>): boolean =>
  Math.max(duty.bed, duty.hotend) > HEATING || temp.bed > temp.ambient + 8 || temp.hotend > temp.ambient + 20;
/** On the printer's clock. The official firmware copies a small file for 3 s before the motors turn. The clock of another machine may be behind. */
export const touchedLately = (now: bigint, touch: bigint | null): boolean => touch !== null && now >= touch && now - touch < 10_000_000_000n;
/** After Klipper is up, on the printer's clock, any firmware shows its menu. Forge-X's cannot be told from its picture. */
const MENU_NS = 30_000_000_000n;

interface Place { toggle: HTMLButtonElement; text: HTMLElement; question: HTMLElement }

export class StickControl {
  /** For the controls beside the printer. */
  readonly tools: readonly [toggle: HTMLElement, files: HTMLElement, restart: HTMLElement, text: HTMLElement, question: HTMLElement, print: HTMLButtonElement];
  /** For the panel in which the machine is chosen. */
  readonly choice: HTMLElement;
  /** Null until it is read from the browser. */
  store: StickStore | null = null;
  /** The visitor wants to see the files. */
  onFiles: (() => void) | null = null;
  /** Files to print are on the stick, which goes into the port of the next machine if none runs. */
  onPrint: (() => void) | null = null;
  /** Said about files that were brought to be printed, until it is closed or the next ones come. */
  said = '';
  /** Files were brought, none of them to print: only the note tells of them. */
  private others = false;
  /** The files that were brought last could not be written; `notice` has the reason. */
  private failed = false;
  /** Names of the files whose way to the print is shown: until a print begins or the stick is out. */
  private way: readonly string[] | null = null;
  /** Those of them that move the print head before they home it. */
  private unhomed: readonly string[] = [];
  /** Forge-X is on the stick, which goes in once the official software has started: it changes files that this writes. */
  private later = false;
  /** The stock software of the disk in the port has started. */
  private ran = false;
  /** What the printer did at the last look, as far as a text depends on it. */
  private does = '';
  /** Names on the stick when this start of the printer came to install a package from it. */
  private found: readonly string[] = [];
  /** Klipper has come since the start, and the note of the last package still stands. */
  private ends = false;
  private readonly prints = document.createElement('input');
  /** Something has changed that a view of the stick shows. */
  onChange: (() => void) | null = null;
  /** There is a question, which the visitor may not see. */
  onQuestion: (() => void) | null = null;
  /** Whether the browser has room for an install of Forge-X on the printer's disk. null: not known. */
  roomForForgeX: () => Promise<boolean | null> = async () => null;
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
  /** The printer's clock at the first sight of its Klipper since the start. */
  private klipper: bigint | null = null;
  /** The boot stage at the last look: it only falls when the printer restarts. */
  private stage = 0;
  /** Whether any stick is in the port; null where the port does not tell or not yet. */
  private there: boolean | null = null;
  /** Said at first sight of a stick that is not from here. */
  private foreign: string | null = null;
  private deaf: (() => void) | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private busy = 0;
  /** The machine is given the stick, which takes a while: seconds on a busy disk, or until a save is done. */
  private writing = false;
  private back: ReturnType<typeof setTimeout> | null = null;
  private notice = '';
  /** What the printer has changed on the stick. */
  private news = '';
  /** No stick of others was told about since the page has this port. */
  private first = true;

  constructor(private readonly told: () => PrinterRules, open: () => Promise<StickStore> = StickStore.open, private readonly left: ReadLeft = async () => false) {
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
    this.prints.type = 'file';
    this.prints.multiple = true;
    this.prints.accept = '.gcode,.gx,.g,.3mf';
    this.prints.addEventListener('change', () => {
      const files = [...(this.prints.files ?? [])].map(asStickFile);
      this.prints.value = '';
      if (files.length > 0) void this.bring(files);
    });
    const print = () => button('Print a G-code file', () => this.choosePrints());
    const files = () => button('Files on the stick', () => this.onFiles?.());
    this.restart = button('Restart the printer', () => void this.startAgain());
    this.tools = [beside.toggle, files(), this.restart, beside.text, beside.question, print()];
    this.choice = document.createElement('fieldset');
    this.choice.className = 'stick';
    // No legend: WebKit draws the line above the fieldset through it.
    const title = document.createElement('h3');
    title.textContent = 'USB stick';
    this.choice.setAttribute('aria-label', title.textContent);
    const note = document.createElement('p');
    note.append(
      'Your own stick for the printer\'s USB port, with files to print or an update package. The printer looks for updates only while it starts. More versions: ',
      Object.assign(document.createElement('a'), { href: FORGE_X, target: '_blank', rel: 'noreferrer', textContent: 'releases of Forge-X' }), '.',
    );
    this.choice.append(title, note, print(), before.toggle, files(), before.text, before.question);
    this.opened = open();
    void this.opened.then((s) => {
      this.store = s;
      void this.turn(() => this.recover(), undefined);
      this.settle(0);
      const look = () => {
        if (document.visibilityState !== 'visible') return;
        void s.look().then((changed) => { if (changed) void this.turn(() => this.recover(), undefined); })
          .catch((e: unknown) => console.warn('The stored USB stick cannot be opened:', e));
      };
      if (s.elsewhere) for (const [on, event] of [[document, 'visibilitychange'], [window, 'focus']] as const) on.addEventListener(event, look);
    });
    this.use(null);
  }

  /** What the page tells of a printer that starts again is only this start. */
  private rules(): PrinterRules {
    const now = this.told();
    if (this.port !== null && (now.startedOnce === true || now.home)) this.ran = true;
    return { ...now, found: this.found, ...(this.ran && { startedOnce: true }) };
  }

  /** The page shows a machine with a port. */
  get usable(): boolean {
    return this.shown !== null;
  }

  get canRestart(): boolean {
    return this.shown?.canRestart === true;
  }

  /** The panel in which the machine is chosen shows the stick. */
  get ready(): boolean {
    return this.choice.checkVisibility();
  }

  /** Whether a stick is in the port, or will be in that of the next machine. */
  get plugged(): boolean {
    return this.foreign !== null || this.store?.plugged === true;
  }

  /** A package is on it, and it is in the port or will be. */
  get packaged(): boolean {
    return this.foreign === null && this.store?.plugged === true && describe(this.store, this.rules()).update;
  }

  /** What to know about the stick now. */
  get text(): string {
    const parts = [this.said, this.waits, this.writing && this.plugged ? 'The stick is on its way into the port, which can take some seconds.' : '', this.notice, this.news];
    if (this.foreign !== null) parts.push(this.foreign);
    else if (this.store) parts.push(this.content(this.store));
    return parts.filter((t) => t !== '').join(' ');
  }

  private get waits(): string {
    if (this.later && !this.plugged) return LATER;
    return this.port?.repeats && this.store?.plugged ? REPEATS : '';
  }

  private content(store: StickStore): string {
    return describe(store, { ...this.rules(), out: !store.plugged, ...(this.later && { startedOnce: true }) }).text;
  }

  /** What to say over the picture about files that were just brought. */
  get note(): string {
    const { store } = this;
    const more = this.others && store ? [this.waits, this.content(store)] : [];
    return [this.said, this.failure, ...more].filter((t) => t !== '').join(' ');
  }

  /** Why the files that were brought last are not on the stick, if they were wanted there. */
  get failure(): string {
    return this.failed ? this.notice : '';
  }

  /** Whether what the printer writes to the stick comes back to it; null without a machine. */
  get keeps(): boolean | null {
    return this.port?.keepsUsb ?? null;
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

  /** A machine has just been switched on, and its firmware looks at the stick a few seconds later. Or it has repeated its run. */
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
    this.restarted();
    this.deaf?.();
    this.deaf = this.there = this.foreign = null;
    this.port = port;
    this.ran = false;
    this.holder = null;
    this.first = true;
    this.deaf = port?.onUsb?.((plugged) => {
      const known = this.there !== null;
      this.there = plugged;
      if (!known && port.usbMark) void this.turn(() => this.recognise(port), undefined);
      else this.follow();
    }) ?? null;
    this.settle(0);
  }

  /** The stick that this page put in before it was opened again. The printer may have written to it. */
  private async recognise(port: UsbPort): Promise<void> {
    const store = await this.opened;
    if (store.lent === null || await port.usbMark?.() !== store.lent || port !== this.port || this.holder) return;
    if (this.there) {
      this.holder = port;
      store.setPlugged(true);
    } else await this.pull(port);
  }

  /** Out of the port, and what the printer has written into the store. */
  private async pull(port: UsbPort): Promise<void> {
    const store = await this.opened;
    const mine = store.lent !== null && store.image === null;
    await port.unplugUsb(mine ? async (read) => {
      // Another page may have put its own in since.
      if (!port.usbMark || await port.usbMark() === store.lent) await this.takeOver(store, read);
      store.lend(null);
    } : undefined);
    store.lend(null);
  }

  /** The end of a page or of its machine pulls the stick too. */
  private async recover(): Promise<void> {
    const store = await this.opened;
    if (store.lent === null || store.image !== null || this.holder) return;
    await this.left(store.usb(), store.lent, async (read) => {
      await this.takeOver(store, read);
      store.lend(null);
    });
  }

  private async takeOver(store: StickStore, read: FatRead): Promise<void> {
    try {
      this.news = newsOf(await store.take(await readFat32(read, STICK_BYTES)));
    } catch (e) {
      this.news = `What the printer wrote to the stick could not be taken over${e instanceof FatError ? ', its file system is damaged' : `: ${message(e)}`}. Your files are as before.`;
    }
  }

  /** Take the stick out or put it in. `careful`: ask before a print could end. */
  async toggle(careful = false): Promise<void> {
    const store = await this.opened;
    if (!this.plugged) return this.plug();
    if (careful && this.printsFrom() && !await this.ask(`${this.doing()}, perhaps from the stick. Take it out?`, 'Take it out', 'Leave it in', true)) return;
    this.notice = '';
    if (this.foreign !== null) return void await this.pullForeign();
    store.setPlugged(false);
    this.settle(0);
  }

  /** Put it in, in the place of one that is not from here if the visitor agrees. */
  async plug(): Promise<void> {
    const store = await this.opened;
    this.notice = this.news = '';
    this.later = false;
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

  /** Asks for files to print. Call it in a click: browsers open the dialog only then. */
  choosePrints(): void {
    this.prints.click();
  }

  /** A package on the stick, the stick into the port, and a restart, at which the printer installs it. */
  async install(pack: StickFile): Promise<void> {
    this.later = false;
    if (isForgeX(pack.name) && !this.stockRan()) {
      // The stick must not be in at the first start.
      if (this.foreign === null && this.store?.plugged) await this.toggle(true);
      if (this.store?.plugged || !await this.add([pack], '')) return;
      this.later = this.others = true;
      return this.draw();
    }
    if (await this.bring([pack])) await this.offerRestart(isForgeX(pack.name));
  }

  private stockRan(): boolean {
    return this.port !== null && this.rules().startedOnce === true;
  }

  private async offerRestart(forgeX: boolean): Promise<void> {
    await this.queue;
    const small = forgeX && await this.roomForForgeX() === false;
    const { shown } = this;
    if (!this.packaged || !shown?.canRestart || this.holder !== shown || this.rules().off) return;
    const more = small ? `${NO_ROOM} Restart it anyway?` : `${forgeX ? `${FORGE_X_TIME} ` : ''}Restart it now?`;
    if (await this.ask(`The printer installs the package when it starts. ${more}`, 'Restart it', 'Later', false, true) && this.holder === shown) await this.startAgain();
  }

  /** Files on the stick and the stick into the port. Whether both was done. */
  async bring(files: readonly StickFile[]): Promise<boolean> {
    this.said = this.notice = '';
    this.others = this.failed = false;
    const store = await this.opened;
    const taken = new Set(store.entries.map((e) => nameKey(e.path)));
    const said: string[] = [];
    const good: StickFile[] = [];
    const prints: string[] = [];
    const unhomed: string[] = [];
    const { shows, forgeXStarts, forgeXReads } = this.rules();
    const forgeX = forgeXReads && (shows ?? (forgeXStarts ? 'forge-x' : 'official')) === 'forge-x';
    for (const f of unpacked(files)) {
      // What lies in a folder is the visitor's own order.
      if (f.name.includes('/') || !isPrint(f.name)) {
        good.push(f);
        continue;
      }
      const { refused, warning } = await examine(f);
      if (refused !== null) said.push(refused);
      else {
        const shown = readable(f.name, taken, forgeX);
        const name = stickName(shown);
        taken.add(nameKey(name));
        if (name !== f.name) said.push(`${shown === f.name ? 'A USB stick cannot take' : 'The display cannot show'} the name ${f.name}. On the stick it is ${name}.`);
        if (warning !== null) said.push(warning);
        good.push({ ...f, name });
        prints.push(name);
        if (await movesUnhomed(f)) unhomed.push(name);
      }
    }
    this.said = said.join(' ');
    this.draw();
    if (good.length === 0) return false;
    if (!await this.add(good, '')) {
      this.failed = true;
      this.draw();
      return false;
    }
    this.others = prints.length === 0;
    await this.plug();
    const own = this.store?.plugged === true;
    if (this.others || !this.plugged) return own;
    this.way = prints;
    this.unhomed = unhomed;
    this.onPrint?.();
    return own;
  }

  /** The visitor has read what was said. */
  hush(): void {
    this.said = '';
    this.others = this.failed = false;
    this.draw();
  }

  /** Files wait for their print. */
  get toPrint(): boolean {
    return this.way !== null;
  }

  /** The way to the print on the display, or how to get there; null once it is of no use. Call it often. */
  wayNow(s: Pick<TwinSnapshot, 'duty' | 'motorStepHz' | 'bootStage' | 'vtimeNs'>): string | null {
    const { way } = this;
    const { off, installs, forgeXStarts, forgeXBegins } = this.rules();
    if (s.bootStage < this.stage) this.restarted();
    this.stage = s.bootStage;
    if (installs !== true) this.found = [];
    else if (this.found.length === 0) this.found = this.store?.entries.map((e) => e.path) ?? [];
    const does = [off, installs, forgeXStarts, forgeXBegins].join();
    if (does !== this.does) {
      this.does = does;
      this.draw();
    }
    if (!this.shown || s.bootStage < Ad5mBootStage.AD5M_STAGE_KLIPPER) this.klipper = null;
    else if (this.klipper === null) {
      this.klipper = s.vtimeNs;
      this.ends = true;
    }
    if (this.klipper === null) this.ends = false;
    else if (this.ends && !forgeXBegins) {
      // The install is done, and what to do at its end with it.
      this.ends = false;
      if (!this.plugged && !this.later && this.others) this.hush();
    }
    if (this.later && this.klipper !== null && !this.plugged && this.stockRan()) {
      this.later = false;
      void this.plug().then(() => this.offerRestart(true));
    }
    if (!way) return null;
    const only = way.length === 1 ? way[0]! : null;
    if (!this.plugged || (this.shown && s.motorStepHz.some((hz) => hz !== 0) && Math.max(s.duty.bed, s.duty.hotend) > HEATING)) this.way = null;
    else if (this.writing) return `${only ?? `${way.length} files`} ${only === null ? 'are' : 'is'} on the way to the printer.`;
    else if (this.klipper === null || !(this.rules().home || this.rules().restored || s.vtimeNs - this.klipper >= MENU_NS)) {
      return `${only ?? `${way.length} files`} ${only === null ? 'are' : 'is'} on the stick. ${this.rules().installs ? 'The printer installs a package first, its display tells how far it is.' : this.shown || this.port ? 'The printer is starting.' : this.rules().comes ? 'The real firmware is on its way.' : 'Start the real firmware to print.'}`;
    }
    else return wayText(way, this.rules().shows, this.rules().forgeXReads, this.unhomed);
    return null;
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
      const prints = this.printsFrom();
      const why = prints ? `${this.doing()}, perhaps from the stick.` : this.holder.usbUsed?.(BUSY_MS) ? 'The printer is using the stick right now.' : null;
      if (why && !await this.ask(`${why} Take it out for the change?`, 'Take it out', 'Cancel', prints)) return false;
    }
    return this.turn(async () => {
      const { holder } = this;
      if (holder) {
        await this.pull(holder);
        this.holder = null;
      } else await this.recover();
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
  ask(text: string, yes: string, no: string, danger = false, restart = false): Promise<boolean> {
    this.question?.answer(false);
    return new Promise((resolve) => {
      this.question = {
        text, yes, no, danger, restart,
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

  /** Another restart would cut short what this one began, for example an install. */
  private restarted(): void {
    if (this.question?.restart) this.question.answer(false);
  }

  async startAgain(): Promise<void> {
    const printer = this.shown;
    if ((this.mayPrint() || (this.rules().touched && !this.rules().off)) && !await this.ask(`${this.doing()}. A restart ends it.`, 'Restart it', 'Let it print', true, true)) return;
    if (this.shown !== printer) return;
    this.restarted();
    printer?.send({ op: 'reset' });
  }

  private mayPrint(): boolean {
    const { printing, warm, moves, off } = this.rules();
    // Switched off, it only cools down.
    return !off && (printing || warm === true || moves === true);
  }

  private printsFrom(): boolean {
    return this.mayPrint() && this.rules().shows !== 'official';
  }

  private doing(): string {
    const { printing, warm, moves } = this.rules();
    if (printing) return 'The printer is printing';
    if (warm) return 'The printer is warm or heating, so a print may be paused or about to begin';
    return moves ? 'The printer is moving, so a print may be about to begin' : 'The display was touched a moment ago, so a print may be about to begin';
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
      if (!port || !store || this.back !== null || port.repeats) return;
      if (!store.plugged) {
        if (this.holder) await this.pull(this.holder);
        this.holder = null;
        return;
      }
      if (this.holder || this.foreign !== null || (port.onUsb && this.there !== false)) return;
      const refused = refusal(port, describe(store, this.rules()).update);
      try {
        if (refused) throw new Error(refused);
        await this.recover();
        const mark = crypto.randomUUID();
        store.lend(mark);
        const slow = setTimeout(() => {
          this.writing = true;
          this.draw();
        }, SLOW_MS);
        try {
          await port.plugUsb(store.usb(), mark);
        } finally {
          clearTimeout(slow);
          this.writing = false;
        }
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
      this.follow();
      this.draw();
    });
    this.queue = mine;
    return mine;
  }

  /** What the port tells. A change made here is no news. */
  private follow(): void {
    if (this.busy > 0 || this.there === null) return;
    const text = this.first ? BEFORE : MEANWHILE;
    this.first = false;
    if (this.there === false) {
      this.foreign = null;
      // Taken out somewhere else.
      if (this.holder && this.back === null) {
        const { holder } = this;
        this.holder = null;
        this.store?.setPlugged(false);
        void this.turn(() => this.pull(holder), undefined);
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
  const yes = button(q.yes, () => q.answer(true));
  if (q.danger) yes.className = 'danger';
  box.replaceChildren(text, yes, button(q.no, () => q.answer(false)));
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** For the visitor, or empty. The names come from the printer. */
export function newsOf({ written, deleted, unread }: Changed): string {
  const list = (paths: readonly string[]) => `${paths.slice(0, NAMES).join(', ')}${paths.length > NAMES ? ` and ${paths.length - NAMES} more` : ''}`;
  return [
    written.length > 0 ? `The printer wrote ${list(written)}.` : '',
    deleted.length > 0 ? `The printer deleted ${list(deleted)}.` : '',
    unread.length > 0 ? `Damaged on the stick and not taken over: ${list(unread)}.` : '',
  ].filter((t) => t !== '').join(' ');
}

/** Why a stick with an `update` does not go into this machine, or null. */
export function refusal(port: Pick<UsbPort, 'canRestart'>, update: boolean): string | null {
  return update && !port.canRestart
    ? 'This version of the emulator cannot finish an update, because it cannot restart the printer. The stick stays out.' : null;
}

export const EMPTY = 'The stick is empty.';

/** What is on the stick, and what the printer does with it. */
export function describe(store: Pick<StickStore, 'entries' | 'image'>, rules: StickRules): Pick<StickContent, 'text' | 'update'> {
  if (store.image) return { update: false, text: `The stick is ${store.image.name}. What the printer writes to it does not change your file.` };
  const files = store.entries.filter((e) => !e.folder).sort((a, b) => b.modified - a.modified);
  if (files.length === 0) return { update: false, text: EMPTY };
  const { text, update } = stickContent(files.map((e) => e.path), rules);
  const more = files.length > NAMES ? ` and ${files.length - NAMES} more` : '';
  return { update, text: `On the stick: ${files.slice(0, NAMES).map((e) => e.path).join(', ')}${more}. ${text}` };
}

/** An update that is unpacked in one folder: the printer wants its files at the top of the stick. */
export function unpacked(files: readonly StickFile[]): readonly StickFile[] {
  const top = `${files[0]?.name.split('/')[0] ?? ''}/`;
  if (!files.every((f) => f.name.startsWith(top))) return files;
  const inside = files.map((f) => ({ ...f, name: f.name.slice(top.length) }));
  return stickContent(inside.map((f) => f.name), { forgeX: true, startedOnce: true, forgeXReads: true, forgeXRuns: false, forgeXStarts: false }).atStart ? inside : files;
}

export function asStickFile(f: File): StickFile {
  // "folder/a.txt" for a chosen folder, else empty.
  return { name: f.webkitRelativePath || f.name, data: f, modified: new Date(f.lastModified) };
}
