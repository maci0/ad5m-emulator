// Starts the machine that runs in this browser. What the page showed before
// goes on until the firmware draws its first picture, or until the visitor
// wants to see the start.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Moment } from '../disk/changes';
import { pinsOf, recipeAt } from '../disk/published';
import { type PickedDisk, recipeId } from '../disk/recipe-disk';
import { cpuSpeedOf, emmcOf, type PowerOn, powerOnOf, timedOf } from '../vm/power-on';
import { impatient, Patience, type Trouble } from '../fetch-bytes';
import { STAGES } from '../panels/stages';
import type { TimedRecords } from '../scene/timeline';
import type { TwinBackend } from '../twin/backend';
import type { Input } from '../twin/command-ring';
import { isHome } from '../twin/chapters';
import type { SharedMachine } from '../twin/share-link';
import { type Obstacle, type StateDigest, WasmBackend } from '../twin/wasm-backend';
import { Ad5mBootStage as Stage, Ad5mInput } from '../twin/layout.gen';
import type { DiskRead } from '../vm/disk-ring';
import { openDisk } from '../vm/disk-source';
import { loadEmulator } from '../vm/emulator';
import { missingFeature, type SavedState } from '../vm/machine';
import { type About, stateKey } from '../vm/state-store';
import { storedMachine } from '../vm/stored-machine';
import { dropPlastic, loadPlastic, storePlastic } from './plastic-store';
import type { OpeningView } from '../twin/opening';
import type { UsbPort } from './stick';

/** By Ad5mBootStage. */
const POLL_MS = 500;
const LOG_BYTES = 1 << 20;
/** For a start that is cancelled before it has a machine. */
const LET_GO_MS = 1000;

/** Boot stages that the twin takes from the guest. READY comes after them. */
const STEPS: readonly (readonly [stage: number, name: string])[] = [
  [Stage.AD5M_STAGE_UBOOT, 'U-Boot loads the kernel'],
  [Stage.AD5M_STAGE_KERNEL, 'The kernel runs'],
  [Stage.AD5M_STAGE_USERSPACE, 'The system starts its programs'],
  [Stage.AD5M_STAGE_UI, 'The printer\'s program draws on the display'],
  [Stage.AD5M_STAGE_KLIPPER, 'Klipper has set up both boards'],
];
/** Of a machine whose kernel is started directly. */
const DIRECT_STEPS = STEPS.slice(1);
/** No event tells this: it is read from the display, see poll(). */
const READY = 'The printer is ready';
/**
 * The stock firmware 5.2.0 says "Initialization..." for 8.5 s after the last
 * stage. A display that is not known, as that of Forge-X, is taken for ready
 * after this time of the printer's clock. That number is a guess.
 */
const READY_NS = 15_000_000_000n;

export interface Machine extends Omit<TwinBackend, 'dispose'>, Omit<UsbPort, 'snapshot'> {
  /** Settles when the disk is no longer read. */
  dispose(): Promise<void>;
  /** See WasmBackend. */
  readonly stands: boolean;
  /** After DiskUse.full. */
  retryDisk(): void;
  /** Its disk keeps the state of this moment for a saved machine, or of none. */
  releaseDisk(kept: Moment | null): void;
}

/** The disk of a running machine. */
export interface DiskUse {
  /** Hash of its base. */
  id: string;
  /** The recipe of its base, as recipeName() names it. null: an own image. */
  recipe: string | null;
  /** What the printer writes is kept in this browser. */
  stores: boolean;
  /** Instead, this is the machine of a link, or was saved from one, and leaves the visitor's printers alone. */
  shared: boolean;
  /** The stock software has run on it before; null: not known. */
  startedOnce: boolean | null;
  /** The version of Forge-X on it at the last start of the printer, null without it; undefined: not known. */
  readonly forgeX: string | null | undefined;
  /** The version of the official software on it at that start; null, undefined: not known. */
  readonly software: string | null | undefined;
  /** Bytes of it. */
  bytes: number;
  /** The browser has no room for a write, and the machine stands still. */
  full: boolean;
  onChange: (() => void) | null;
}

/** A machine for one disk. */
export interface Made {
  machine: Machine;
  /** It goes on from the saved state. */
  restored: boolean;
  /** The print on its bed when it was saved. */
  plastic: TimedRecords | null;
  /** Its present state. The machine is paused after it and may be after a failure. */
  read: () => Promise<SavedState>;
  /** Stores that state for a later visit in place of an earlier one and returns the size. */
  keep: (state: SavedState, about: About) => Promise<number>;
  disk: DiskUse;
  run: Run;
}

/** What makes the run of a machine repeatable. */
export interface Run extends PowerOn {
  /** The printer's clock at power on, ms. */
  startTime: number;
  /** See WasmBackend.history() and digest(). */
  history(): readonly Input[] | Obstacle;
  digest(): Promise<StateDigest>;
  /** Settles when a repeated run has reached its end, where the machine is paused. null: none is repeated. */
  repeated: Promise<StateDigest> | null;
}

/** The run of a link, and where this site has its machine. */
export interface SharedRun extends SharedMachine {
  /** Directory of the emulator. */
  dir: string;
  /** Both the emulator and the disk are those that the page offers. */
  current: boolean;
}

/** What the end of the emulator means while it repeats the run of a link: over its last picture, and where it had none yet. */
const CUT = 'The run of the link did not reach its end, so this is not the state that was shared.';
const CUT_UNSEEN = 'The run of the link did not reach its end, so the state that was shared cannot be shown.';

/** The run of a link that is being repeated. */
export interface Repeat {
  /** Virtual time in s. */
  at: number;
  until: number;
  /** null until it is over. */
  same: boolean | null;
}

/** What a start loads and what keeps it from going on. */
export interface Loading {
  /** The start is no longer wanted. */
  signal: AbortSignal;
  /** Bytes of the emulator so far, or of the open software for the disk, whose sum is not known. */
  onBytes(what: 'emulator' | 'disk', done: number, total: number): void;
  /** null: nothing any more. `again` tries once more what has failed. */
  onTrouble(t: Trouble | null, again: () => void): void;
}

export interface Maker {
  /**
   * With `shared`, repeats that run. With `restore`, from the saved state if that belongs to this disk. `version` is null
   * for an own image. `emulator`: directory of another emulator than that of the page. `savedBy`: that of the one
   * that saved the machine, if this one replaces it.
   */
  make(disk: PickedDisk, restore: boolean, version: string | null, shared: SharedRun | null, on: Loading, emulator: string | null, savedBy: string | null): Promise<Made>;
  /** Names the build of the emulator; a saved state only fits its own. */
  build(emulator: string | null): Promise<string>;
}

interface Attempt {
  machine: Machine | null;
  made: Made | null;
  /** The visitor asked for the saved machine. */
  wanted: boolean;
  since: number;
  /** Wall time in ms at which each of STEPS and then READY was seen. */
  seen: number[];
  /** The printer's clock when the last of STEPS was seen. */
  boards: bigint;
  /** As in Progress. */
  installs: boolean;
  doing: string;
  /** Ends the downloads of the start. */
  abort: AbortController;
  /** Settles when the maker is done with the disk. */
  making: Promise<unknown>;
  trouble: { is: Trouble; again: () => void } | null;
  shown: boolean;
  timer: ReturnType<typeof setInterval> | null;
  shared: SharedRun | null;
  /** Directory of its emulator, or null for that of the page. */
  emulator: string | null;
  /** As in Maker.make(). */
  savedBy: string | null;
  same: boolean | null;
  /** Whether its run could be repeated when that was last looked at. */
  repeats: boolean;
  /** It has switched itself off and can be switched on. */
  off: boolean;
  /** A machine has run in it. */
  ran: boolean;
  stands: Progress['stands'];
  /** When and why it stopped by itself after it was shown. */
  ended: { at: number; why: string } | null;
}

/** A start, as far as it has got. Times are in seconds. */
export interface Progress {
  doing: string;
  /** A file does not come: the start, or the machine that runs, waits for it. */
  trouble: Trouble | null;
  waited: number;
  steps: readonly { name: string; at: number | null }[];
  /** The machine's own clock and its speed against ours, once it runs. */
  own: { time: number; speed: number } | null;
  shown: boolean;
  /** The printer's own seconds since the last step, or null before it runs and once it is ready. */
  still: number | null;
  /** A package was on the stick when this start came to look for one: the printer installs it. */
  installs: boolean;
  /** Its kernel is started without boot0 and U-Boot; null: not known yet. */
  direct: boolean | null;
  /** Forge-X was on the disk when the printer started. */
  forgeX: boolean;
  /** The printer is ready. */
  done: boolean;
  /** Whether it goes on from the saved state; null if that was not asked for. */
  restored: boolean | null;
  /** The printer has switched itself off. Its power button starts it again. */
  off: boolean;
  /** The emulator stands and may never go on: before the printer ran, while it restarts, or while it runs. Else null. */
  stands: 'start' | 'restart' | 'run' | null;
  /** Why the shown machine stopped by itself, or null. Nothing here changes after that. */
  ended: string | null;
}

export class BrowserMachine {
  /** The start got further, ended or failed. */
  onChange: (() => void) | null = null;
  /** A machine has begun to run, before its system starts. Again once that of a link has repeated its run. */
  onRun: ((port: UsbPort) => void) | null = null;
  /** A machine ends, or is not started after all. */
  onEnd: (() => void) | null = null;
  /** The disk is an image of the visitor, whose firmware may be any. */
  own = false;
  /** Whether the disk can take Forge-X: an own image, or a recipe that says so. */
  addOns = false;
  /** Whether Forge-X on it can read a USB stick: a recipe that says so. An own image is not known, and counts as yes. */
  forgeXReads = false;
  /** Whether a package is on the stick in the port. */
  packaged: () => boolean = () => false;
  /** Why the last start failed, or null. */
  failure: string | null = null;
  /** The emulator that saved the machine, after the one that replaces it could not open it. It stays while the machine goes on in its own. */
  unopened: string | null = null;
  /** The emulator ended while it repeated the run of a link: what the visitor sees then, or null. */
  cut: string | null = null;
  /** A machine was shown on this page. OpeningView cannot leave it: another one needs a new page. */
  spent = false;
  private attempt: Attempt | null = null;
  /** The start before this one, which may still hold the disk. */
  private leaving: Promise<unknown> | null = null;

  constructor(
    private readonly view: Pick<OpeningView, 'attachLive' | 'report' | 'liveRate'>,
    private readonly maker: Maker,
    private readonly now: () => number = () => performance.now(),
  ) {}

  progress(): Progress | null {
    const a = this.attempt;
    if (!a) return null;
    const s = a.machine?.snapshot() ?? null;
    // Once shown, the header tells its clock and speed too: the same measurement for both.
    const told = (a.shown && this.view.liveRate()) || (s && { atNs: s.vtimeNs, x: s.timeRatio });
    return {
      doing: a.doing,
      trouble: a.trouble?.is ?? null,
      waited: ((a.ended?.at ?? this.now()) - a.since) / 1000,
      steps: [...stepsOf(a).map(([, name]) => name), READY].map((name, i) => ({ name, at: a.seen[i] === undefined ? null : (a.seen[i] - a.since) / 1000 })),
      own: told && { time: Number(told.atNs / 1_000_000n) / 1000, speed: told.x },
      still: s && !finished(a) && !a.off ? Number((s.vtimeNs - a.boards) / 1_000_000n) / 1000 : null,
      installs: a.installs,
      direct: a.made?.run.direct ?? null,
      forgeX: typeof this.disk?.forgeX === 'string',
      shown: a.shown,
      done: finished(a) || a.off,
      off: a.off,
      restored: a.wanted && a.made ? a.made.restored : null,
      stands: a.stands,
      ended: a.ended?.why ?? null,
    };
  }

  /** It has been handed to the page, which then shows its state and its end. */
  get shown(): boolean {
    return this.attempt?.shown === true;
  }

  /** The print that belongs to a restored machine, once. */
  takePlastic(): TimedRecords | null {
    const made = this.attempt?.made;
    if (!made?.restored) return null;
    const { plastic } = made;
    made.plastic = null;
    return plastic;
  }

  /** The build of the machine that runs, else that of the page. */
  build(): Promise<string> {
    return this.maker.build(this.emulator);
  }

  /** Directory of the emulator if the machine runs in another one than that of the page. */
  get emulator(): string | null {
    return this.attempt?.shared?.dir ?? this.attempt?.emulator ?? null;
  }

  /** Where a USB stick goes, if the page shows this machine. */
  get port(): UsbPort | null {
    return this.attempt?.shown ? this.attempt.machine : null;
  }

  /** Keep the machine for a later visit, in place of an earlier one, which stays if this fails. It stands still meanwhile. */
  async save(what: Pick<About, 'version' | 'build' | 'recipe'>): Promise<{ bytes: number; about: About }> {
    const a = this.attempt;
    if (!a?.made) throw new Error('No printer is running.');
    const { machine, read, keep, disk } = a.made;
    // The emulator would wait for its disk before it writes anything.
    if (disk.full) throw new Error('it stands still, because this browser has no room for its disk. Make room first');
    if (a.stands) throw new Error('its emulator stands still');
    if (a.trouble) throw new Error('it stands still until a part of its disk has come');
    try {
      const state = await read();
      const about = { ...what, ...(disk.software && { software: disk.software }), at: Date.now(), own: Number((machine.snapshot()?.vtimeNs ?? 0n) / 1_000_000n) / 1000 };
      return { bytes: await keep(state, about), about };
    } finally {
      machine.resume();
    }
  }

  /** `restore`: go on from the saved state if it belongs to this disk, else start from power on. `emulator`, `savedBy` as in Maker.make(). */
  async start(disk: PickedDisk, restore = false, version: string | null = null, shared: SharedRun | null = null, emulator: string | null = null, savedBy: string | null = null): Promise<void> {
    await this.stop();
    const mine: Attempt = { machine: null, made: null, wanted: restore, since: this.now(), seen: [], boards: 0n, installs: false, doing: 'Loading the emulator', abort: new AbortController(), making: Promise.resolve(), trouble: null, shown: false, timer: null, shared, emulator, savedBy, same: null, repeats: true, off: false, ran: false, stands: null, ended: null };
    this.attempt = mine;
    this.failure = this.cut = null;
    if (!restore || savedBy !== null) this.unopened = null;
    this.own = disk.kind === 'blob';
    this.addOns = disk.kind === 'blob' || disk.recipe.add_ons === true;
    this.forgeXReads = disk.kind === 'blob' || disk.recipe.forge_x_usb === true;
    this.onChange?.();
    try {
      // A cancelled start gives the disk back at once.
      if (this.leaving) await Promise.race([this.leaving, new Promise((r) => setTimeout(r, LET_GO_MS))]);
      if (this.attempt !== mine) return;
      const making = this.maker.make(disk, restore, version, shared, {
        signal: mine.abort.signal,
        onBytes: (what, done, total) => {
          // Of a machine that runs, its own steps are of more interest.
          if (mine.machine && mine.machine.status().phase !== 'loading') return;
          mine.doing = what === 'emulator' ? `Loading the emulator${amount(done, total)}` : `Reading the disk, ${megabytes(done)} loaded for it`;
          this.changed(mine);
        },
        onTrouble: (is, again) => {
          mine.trouble = is && { is, again };
          this.changed(mine);
        },
      }, emulator, savedBy);
      mine.making = making.catch(() => {});
      const made = await making;
      const { machine } = made;
      if (this.attempt !== mine) return void (await machine.dispose());
      mine.made = made;
      mine.machine = machine;
      made.disk.onChange = () => this.onChange?.();
      mine.timer = setInterval(() => this.poll(mine), POLL_MS);
      this.onceRuns(mine, machine);
      // The page says at once that it stopped, so nothing may go on counting.
      machine.onStatus((s) => {
        if (s.phase === 'error' && mine.shown) this.poll(mine);
      });
      void made.run.repeated?.then((d) => this.arrived(mine, d), (e: unknown) => this.fail(mine, `The run of the link stopped early: ${String(e)}`));
      await machine.start();
    } catch (err) {
      this.fail(mine, err instanceof Error ? err.message : String(err));
    }
  }

  private changed(mine: Attempt): void {
    if (this.attempt === mine) this.onChange?.();
  }

  /** The visitor wants another try of the download that has stopped. */
  retryDownload(): void {
    this.attempt?.trouble?.again();
  }

  private onceRuns(mine: Attempt, machine: Machine): void {
    const heard = machine.onStatus((s) => {
      if (s.phase !== 'running') return;
      heard();
      mine.ran = true;
      if (this.attempt === mine) this.onRun?.(machine);
    });
  }

  private arrived(mine: Attempt, d: StateDigest): void {
    if (this.attempt !== mine || !mine.shared) return;
    mine.same = d.digest === mine.shared.digest;
    this.show();
    // It is paused, and its port takes nothing until it runs.
    if (mine.machine) this.onceRuns(mine, mine.machine);
    mine.machine?.resume();
    this.onChange?.();
  }

  /** The run of a link, while and after it is repeated. */
  repeat(): Repeat | null {
    const a = this.attempt;
    if (!a?.shared || (a.ended && a.same === null)) return null;
    const seconds = (ns: bigint) => Number(ns / 1_000_000n) / 1000;
    return { at: seconds(a.machine?.snapshot()?.vtimeNs ?? 0n), until: seconds(a.shared.until), same: a.same };
  }

  /** What makes the present machine repeatable. */
  get run(): Run | null {
    return this.attempt?.made?.run ?? null;
  }

  /** Show the machine now, before it has a picture. */
  show(): void {
    const a = this.attempt;
    if (!a?.machine || a.shown) return;
    a.shown = this.spent = true;
    this.view.attachLive(a.machine);
    this.onChange?.();
  }

  /** It came with a link from an earlier release, so a later visit could not go on with it. */
  get earlier(): boolean {
    return this.attempt?.shared?.current === false;
  }

  /** The disk of the machine, once it is made. */
  get disk(): Readonly<DiskUse> | null {
    return this.attempt?.made?.disk ?? null;
  }

  /** The visitor made room in the browser. */
  retryDisk(): void {
    this.attempt?.machine?.retryDisk();
  }

  /** The saved machine was deleted. What its disk kept for that one is free, and a write that found no room is tried again. */
  dropSaved(): void {
    this.attempt?.machine?.releaseDisk(null);
    this.retryDisk();
  }

  /** Settles when nothing reads the disk any more. */
  async stop(): Promise<void> {
    const a = this.attempt;
    if (!a) return;
    this.attempt = null;
    if (a.timer !== null) clearInterval(a.timer);
    a.abort.abort();
    this.onEnd?.();
    this.onChange?.();
    this.leaving = a.making;
    await a.machine?.dispose();
  }

  private poll(mine: Attempt): void {
    const { machine } = mine;
    if (!machine || this.attempt !== mine) return;
    const st = machine.status();
    if (st.phase === 'error') {
      const cut = mine.shared !== null && mine.same === null;
      if (cut) this.cut = mine.shown ? CUT : CUT_UNSEEN;
      if (!mine.shown) return this.fail(mine, cut ? `${st.message.replace(/\.?$/, '.')} ${CUT_UNSEEN}` : st.message);
      if (mine.timer !== null) clearInterval(mine.timer);
      mine.stands = null;
      mine.ended ??= { at: this.now(), why: st.message };
      this.onChange?.();
      return;
    }
    const stands = !machine.stands ? null : st.phase !== 'loading' ? 'run' : mine.ran ? 'restart' : 'start';
    if (stands !== mine.stands) {
      mine.stands = stands;
      this.onChange?.();
    }
    const s = st.phase === 'loading' ? null : machine.snapshot();
    const stage = s?.bootStage ?? 0;
    const off = s !== null && (s.inputs & Ad5mInput.AD5M_IN_SWITCHED_OFF) !== 0;
    if (off) {
      const news = !mine.off;
      mine.off = true;
      // Saved like this it has no picture to wait for, and only its power button leads on.
      this.show();
      if (news) this.onChange?.();
      return;
    }
    const steps = stepsOf(mine);
    // The printer restarted: its start is followed from the beginning.
    if (mine.off || (mine.seen.length > 0 && stage < steps[Math.min(mine.seen.length, steps.length) - 1]![0])) Object.assign(mine, { off: false, seen: [], installs: false, since: this.now(), wanted: false, boards: s?.vtimeNs ?? 0n });
    if (finished(mine)) {
      const { repeats } = mine;
      mine.repeats = typeof mine.made?.run.history() !== 'string';
      // The run of a link can go on for long after that.
      if ((mine.shared && mine.same === null) || repeats !== mine.repeats) this.onChange?.();
      return;
    }
    // A stage can pass between two looks.
    for (let i = mine.seen.length; i < steps.length && steps[i]![0] <= stage; i++) {
      mine.seen.push(this.now());
      mine.boards = s!.vtimeNs;
      // The system looks at the stick before it draws anything.
      if (steps[i]![0] >= Stage.AD5M_STAGE_KERNEL && steps[i]![0] < Stage.AD5M_STAGE_UI) mine.installs ||= this.packaged();
    }
    if (mine.seen.length === steps.length) {
      const goesOn = mine.wanted && mine.made?.restored === true;
      if (goesOn || s!.vtimeNs - mine.boards >= READY_NS || isHome(machine.framebuffer() ?? new Uint8ClampedArray())) mine.seen.push(this.now());
    }
    if (st.phase === 'loading') {
      mine.doing = `${st.label}${amount(st.done, st.total)}`;
    } else mine.doing = STAGES[stage] ?? String(stage);
    if (stage >= Stage.AD5M_STAGE_UI) this.show();
    this.onChange?.();
  }

  private fail(mine: Attempt, why: string): void {
    if (this.attempt !== mine) return;
    this.failure = why;
    if (mine.made?.restored && !mine.ran) this.unopened = mine.savedBy;
    void this.stop();
    this.view.report(why);
  }
}

/** As long as the disk is not read, that of a published one, unless a link says otherwise. */
const stepsOf = (a: Attempt) => ((a.made?.run.direct ?? a.shared?.direct) ? DIRECT_STEPS : STEPS);
const finished = (a: Attempt): boolean => a.seen.length > stepsOf(a).length;

/** The server may send the file compressed; then only what has arrived is known, and `total` equals `done`. */
function amount(done: number, total: number): string {
  if (total <= 1) return '';
  return done < total ? `, ${(done / 1e6).toFixed(1)} of ${megabytes(total)}` : `, ${megabytes(done)}`;
}

const megabytes = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;

/** Lets the first listener of the console have what was printed before it came. */
export function fromPowerOn(machine: Pick<Machine, 'onConsole'>): void {
  const plain = machine.onConsole.bind(machine);
  const log: Uint8Array[] = [];
  let size = 0;
  const stop = plain((bytes) => {
    log.push(bytes.slice());
    size += bytes.length;
    while (size > LOG_BYTES) size -= log.shift()!.length;
  });
  machine.onConsole = (fn) => {
    stop();
    for (const bytes of log.splice(0)) fn(bytes);
    return plain(fn);
  };
}

/**
 * Tells disks apart for a saved state, which fits only its own disk. For an
 * image: the partition table and the first 4 KiB of every partition, where
 * ext4 keeps the time and count of its last use (Linux, fs/ext4/ext4.h).
 */
async function diskName(disk: PickedDisk, read: DiskRead): Promise<string> {
  if (disk.kind === 'recipe') return recipeId(disk.recipe);
  const parts: Uint8Array[] = [];
  const table = await read(0, 34 * 512);
  parts.push(table);
  const v = new DataView(table.buffer, table.byteOffset, table.byteLength);
  for (let at = 2 * 512; at < table.length; at += 128) {
    const first = Number(v.getBigUint64(at + 32, true)) * 512;
    if (first > 0) parts.push(await read(first, 4096));
  }
  const hash = await crypto.subtle.digest('SHA-256', await new Blob(parts as Uint8Array<ArrayBuffer>[]).arrayBuffer());
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * `own` is the directory with the QEMU module and the boot program of the head
 * board. `chamberPicture` makes what the printer's camera sees, `plastic` is
 * the print on the bed.
 */
export function machineMaker(own: string, chamberPicture: () => Promise<Uint8Array>, plastic: () => TimedRecords | null): Maker {
  const moduleIn = (dir: string) => `${dir}qemu-system-arm.js`;
  return {
    build: (emulator) => stateKey(moduleIn(emulator ?? own), [], impatient()),
    async make(disk, restore, version, shared, on, emulator, savedBy) {
      const dir = shared?.dir ?? emulator ?? own;
      const net: Patience = new Patience((t) => on.onTrouble(t, () => net.again()), on.signal);
      const eboardBoot = await loadEmulator(dir, net, (done, total) => on.onBytes('emulator', done, total));
      let loaded = 0;
      const onDiskLoaded = (bytes: number) => on.onBytes('disk', loaded += bytes, 0);
      on.onBytes('disk', 0, 0);
      const id = await diskName(disk, (await openDisk(disk)).read);
      const recipe = disk.kind === 'recipe' ? recipeAt(disk.packUrl) : null;
      const pins = await pinsOf(dir);
      const lasting = await storedMachine({ moduleUrl: moduleIn(dir), savedBy: savedBy === null ? undefined : moduleIn(savedBy), disk, id, version, recipe, eboardBoot, restore, earlier: emulator !== null, emmc: emmcOf(pins), timed: timedOf(pins), cpuSpeed: cpuSpeedOf(pins),
        on: { signal: on.signal, onDiskLoaded, onTrouble: on.onTrouble.bind(on) },
        ...(shared && { repeat: { startTime: shared.startTime, ...powerOnOf(shared), replay: { inputs: shared.inputs, until: shared.until } } }) });
      const use: DiskUse = {
        id, recipe, stores: lasting.stores, shared: shared !== null || lasting.apart, startedOnce: lasting.startedOnce,
        get forgeX() { return lasting.forgeX; }, get software() { return lasting.software; }, bytes: 0, full: false, onChange: null,
      };
      const machine: WasmBackend = new WasmBackend({
        fastBoot: true, chamberPicture, ...lasting.options, onDiskLoaded,
        onTrouble: (t) => on.onTrouble(t, () => machine.retryDisk()),
        onDiskStored: (bytes) => {
          use.bytes = bytes;
          use.full = false;
          use.onChange?.();
        },
        onDiskFull: () => {
          use.full = true;
          use.onChange?.();
        },
      });
      const end = machine.dispose.bind(machine);
      machine.dispose = async () => {
        await end();
        lasting.free();
      };
      fromPowerOn(machine);
      return {
        machine,
        restored: lasting.restored,
        plastic: lasting.restored ? await loadPlastic() : null,
        read: () => machine.saveState(),
        keep: async (state, about) => {
          const bytes = await lasting.keep(state, about, machine.history(), machine.finger, (kept) => machine.releaseDisk(kept));
          // The machine is saved. Without its print the bed is empty when it goes on, which is no reason to refuse it.
          return bytes + await storePlastic(plastic()).catch((e: unknown) => {
            console.warn('The print on the bed was not saved:', e);
            return dropPlastic().then(() => 0, () => 0);
          });
        },
        disk: use,
        run: {
          startTime: lasting.startTime, ...powerOnOf(lasting), history: () => machine.history(), digest: () => machine.digest(), repeated: shared && machine.replayed(),
        },
      };
    },
  };
}

const CANNOT = 'The real firmware cannot run in this browser.';

/** Why the machine cannot run here, in words for someone who does not know the feature. */
export function unfit(missing: string): string {
  const what = `${CANNOT} It lacks ${missing}, which the emulator needs.`;
  return missing.startsWith('cross-origin')
    ? `${what} Reload the page once. If this text comes back, use a normal window instead of a private one or one inside another app.`
    : `${what} A current Chrome, Edge or Firefox has it.`;
}

/** The emulator takes its whole memory at its start: TOTAL_MEMORY in qemu/patches/0111-wasm-without-asyncify.patch. */
const PAGES = 2 ** 31 / 65536;
const givesMemory = (): boolean => {
  try {
    // The browser takes it back when it needs the room, at the latest for the emulator.
    return new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true }).buffer.byteLength > 0;
  } catch {
    return false;
  }
};

/** Why no machine can run here, or null. */
export function obstacle(missing = missingFeature, memory = givesMemory): string | null {
  const feature = missing();
  if (feature !== null) return unfit(feature);
  return memory() ? null : `${CANNOT} The emulator needs 2 GB of memory in one piece, and the browser did not give it. Close other tabs and programs and reload the page, or use a computer with a current Chrome, Edge or Firefox.`;
}
