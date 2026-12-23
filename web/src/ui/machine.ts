// Starts the machine that runs in this browser. What the page showed before
// goes on until the firmware draws its first picture, or until the visitor
// wants to see the start.
// SPDX-License-Identifier: GPL-2.0-or-later

import { publishedWasm } from '../disk/published';
import type { PickedDisk } from '../disk/recipe-disk';
import { fetchBytes } from '../fetch-bytes';
import { STAGES } from '../panels/stages';
import type { TimedRecords } from '../scene/timeline';
import type { TwinBackend } from '../twin/backend';
import type { Input } from '../twin/command-ring';
import type { SharedMachine } from '../twin/share-link';
import type { Obstacle, StateDigest } from '../twin/wasm-backend';
import { Ad5mBootStage as Stage } from '../twin/layout.gen';
import type { DiskRead } from '../vm/disk-ring';
import { missingFeature, type SavedState } from '../vm/machine';
import { keyOf, stateKey } from '../vm/state-store';
import { loadPlastic, storePlastic } from './plastic-store';
import type { OpeningView } from '../twin/opening';
import type { UsbPort } from './stick';

/** By Ad5mBootStage. */
const POLL_MS = 500;
const LOG_BYTES = 1 << 20;

/** Boot stages that the twin takes from the guest. The last one is not yet "ready"; no event tells that. */
const STEPS: readonly (readonly [stage: number, name: string])[] = [
  [Stage.AD5M_STAGE_KERNEL, 'The kernel runs'],
  [Stage.AD5M_STAGE_USERSPACE, 'The system starts its programs'],
  [Stage.AD5M_STAGE_UI, 'The printer\'s program draws on the display'],
  [Stage.AD5M_STAGE_KLIPPER, 'Klipper has set up both boards, ready seconds later'],
];

export interface Machine extends Omit<TwinBackend, 'dispose'>, Omit<UsbPort, 'snapshot'> {
  /** Settles when the disk is no longer read. */
  dispose(): Promise<void>;
  /** After DiskUse.full. */
  retryDisk(): void;
}

/** The disk of a running machine. */
export interface DiskUse {
  /** Hash of its base. */
  id: string;
  /** What the printer writes is kept in this browser. */
  stores: boolean;
  /** Instead, the window could, but the machine of a link leaves the visitor's printers alone. */
  shared: boolean;
  /** The stock software has run on it before; null: not known. */
  startedOnce: boolean | null;
  /** The version of Forge-X on it at the last start of the printer, null without it; undefined: not known. */
  readonly forgeX: string | null | undefined;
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
  keep: (state: SavedState) => Promise<number>;
  disk: DiskUse;
  run: Run;
}

/** What makes the run of a machine repeatable. */
export interface Run {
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

/** The run of a link that is being repeated. */
export interface Repeat {
  /** Virtual time in s. */
  at: number;
  until: number;
  /** null until it is over. */
  same: boolean | null;
}

export interface Maker {
  /** With `shared`, repeats that run. With `restore`, from the saved state if that belongs to this disk. `version` is null for an own image. */
  make(disk: PickedDisk, restore: boolean, version: string | null, shared: SharedRun | null): Promise<Made>;
  /** Names the build of the emulator; a saved state only fits its own. */
  build(): Promise<string>;
}

interface Attempt {
  machine: Machine | null;
  made: Made | null;
  /** The visitor asked for the saved machine. */
  wanted: boolean;
  since: number;
  /** Wall time in ms at which each of STEPS was seen. */
  seen: number[];
  doing: string;
  shown: boolean;
  timer: ReturnType<typeof setInterval> | null;
  shared: SharedRun | null;
  same: boolean | null;
  /** When and why it stopped by itself after it was shown. */
  ended: { at: number; why: string } | null;
}

/** A start, as far as it has got. Times are in seconds. */
export interface Progress {
  doing: string;
  waited: number;
  steps: readonly { name: string; at: number | null }[];
  /** The machine's own clock and its speed against ours, once it runs. */
  own: { time: number; speed: number } | null;
  shown: boolean;
  /** The last step was seen. */
  done: boolean;
  /** Whether it goes on from the saved state; null if that was not asked for. */
  restored: boolean | null;
  /** Why the shown machine stopped by itself, or null. Nothing here changes after that. */
  ended: string | null;
}

export class BrowserMachine {
  /** The start got further, ended or failed. */
  onChange: (() => void) | null = null;
  /** A machine has begun to run, before its system starts. */
  onRun: ((port: UsbPort) => void) | null = null;
  /** A machine ends, or is not started after all. */
  onEnd: (() => void) | null = null;
  /** The disk is an image of the visitor, whose firmware may be any. */
  own = false;
  /** Whether the disk can take Forge-X: an own image, or a recipe that says so. */
  addOns = false;
  /** Whether Forge-X on it can read a USB stick: a recipe that says so. An own image is not known, and counts as yes. */
  forgeXReads = false;
  /** Why the last start failed, or null. */
  failure: string | null = null;
  /** A machine was shown on this page. OpeningView cannot leave it: another one needs a new page. */
  spent = false;
  private attempt: Attempt | null = null;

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
      waited: ((a.ended?.at ?? this.now()) - a.since) / 1000,
      steps: STEPS.map(([, name], i) => ({ name, at: a.seen[i] === undefined ? null : (a.seen[i] - a.since) / 1000 })),
      own: told && { time: Number(told.atNs / 1_000_000n) / 1000, speed: told.x },
      shown: a.shown,
      done: finished(a),
      restored: a.wanted && a.made ? a.made.restored : null,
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

  build(): Promise<string> {
    return this.maker.build();
  }

  /** Where a USB stick goes, if the page shows this machine. */
  get port(): UsbPort | null {
    return this.attempt?.shown ? this.attempt.machine : null;
  }

  /**
   * Keep the machine for a later visit. It stands still meanwhile. `replacing`
   * is called before the store loses an earlier machine.
   */
  async save(replacing: () => void): Promise<{ bytes: number; own: number }> {
    const a = this.attempt;
    if (!a?.made) throw new Error('No machine is running.');
    const { machine, read, keep } = a.made;
    try {
      const state = await read();
      replacing();
      const bytes = await keep(state);
      return { bytes, own: Number((machine.snapshot()?.vtimeNs ?? 0n) / 1_000_000n) / 1000 };
    } finally {
      machine.resume();
    }
  }

  /** `restore`: go on from the saved state if it belongs to this disk, else start from power on. */
  async start(disk: PickedDisk, restore = false, version: string | null = null, shared: SharedRun | null = null): Promise<void> {
    await this.stop();
    const mine: Attempt = { machine: null, made: null, wanted: restore, since: this.now(), seen: [], doing: 'Reading the disk', shown: false, timer: null, shared, same: null, ended: null };
    this.attempt = mine;
    this.failure = null;
    this.own = disk.kind === 'blob';
    this.addOns = disk.kind === 'blob' || disk.recipe.add_ons === true;
    this.forgeXReads = disk.kind === 'blob' || disk.recipe.forge_x_usb === true;
    this.onChange?.();
    try {
      const made = await this.maker.make(disk, restore, version, shared);
      const { machine } = made;
      if (this.attempt !== mine) return void (await machine.dispose());
      mine.made = made;
      mine.machine = machine;
      made.disk.onChange = () => this.onChange?.();
      mine.timer = setInterval(() => this.poll(mine), POLL_MS);
      const heard = machine.onStatus((s) => {
        if (s.phase !== 'running') return;
        heard();
        if (this.attempt === mine) this.onRun?.(machine);
      });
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

  private arrived(mine: Attempt, d: StateDigest): void {
    if (this.attempt !== mine || !mine.shared) return;
    mine.same = d.digest === mine.shared.digest;
    this.show();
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

  /** Settles when nothing reads the disk any more. */
  async stop(): Promise<void> {
    const a = this.attempt;
    if (!a) return;
    this.attempt = null;
    if (a.timer !== null) clearInterval(a.timer);
    this.onEnd?.();
    this.onChange?.();
    await a.machine?.dispose();
  }

  private poll(mine: Attempt): void {
    const { machine } = mine;
    if (!machine || this.attempt !== mine) return;
    const st = machine.status();
    if (st.phase === 'error') {
      if (!mine.shown) return this.fail(mine, st.message);
      if (mine.timer !== null) clearInterval(mine.timer);
      mine.ended ??= { at: this.now(), why: st.message };
      this.onChange?.();
      return;
    }
    const stage = st.phase === 'loading' ? 0 : machine.snapshot()?.bootStage ?? 0;
    // The printer restarted: its start is followed from the beginning.
    if (mine.seen.length > 0 && stage < STEPS[mine.seen.length - 1]![0]) Object.assign(mine, { seen: [], since: this.now(), wanted: false });
    if (finished(mine)) {
      // The run of a link can go on for long after that.
      if (mine.shared && mine.same === null) this.onChange?.();
      return;
    }
    // A stage can pass between two looks.
    for (let i = mine.seen.length; i < STEPS.length && STEPS[i]![0] <= stage; i++) mine.seen.push(this.now());
    if (st.phase === 'loading') {
      mine.doing = `${st.label}${amount(st.done, st.total)}`;
    } else mine.doing = STAGES[stage] ?? String(stage);
    if (stage >= Stage.AD5M_STAGE_UI) this.show();
    this.onChange?.();
  }

  private fail(mine: Attempt, why: string): void {
    if (this.attempt !== mine) return;
    this.failure = why;
    void this.stop();
    this.view.report(why);
  }
}

const finished = (a: Attempt): boolean => a.seen.length === STEPS.length;

/** The server may send the file compressed; then only what has arrived is known, and `total` equals `done`. */
function amount(done: number, total: number): string {
  if (total <= 1) return '';
  const mb = (bytes: number) => (bytes / 1e6).toFixed(1);
  return done < total ? `, ${mb(done)} of ${mb(total)} MB` : `, ${mb(done)} MB`;
}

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
  const parts: Uint8Array[] = [];
  if (disk.kind === 'recipe') parts.push(new TextEncoder().encode(JSON.stringify(disk.recipe)));
  else {
    const table = await read(0, 34 * 512);
    parts.push(table);
    const v = new DataView(table.buffer, table.byteOffset, table.byteLength);
    for (let at = 2 * 512; at < table.length; at += 128) {
      const first = Number(v.getBigUint64(at + 32, true)) * 512;
      if (first > 0) parts.push(await read(first, 4096));
    }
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
    build: async () => {
      const known = await publishedWasm(own);
      return known === null ? stateKey(moduleIn(own), []) : keyOf(known, []);
    },
    async make(disk, restore, version, shared) {
      const dir = shared?.dir ?? own;
      // Only visitors who start a machine load its code.
      const [{ WasmBackend }, { storedMachine }, { openDisk }, eboardBoot] = await Promise.all([
        import('../twin/wasm-backend'), import('../vm/stored-machine'), import('../vm/disk-source'), fetchBytes(`${dir}eboard_iap_64k.bin`),
      ]);
      const id = await diskName(disk, (await openDisk(disk)).read);
      const lasting = await storedMachine({ moduleUrl: moduleIn(dir), disk, id, version, eboardBoot: new Uint8Array(eboardBoot), restore,
        ...(shared && { repeat: { startTime: shared.startTime, replay: { inputs: shared.inputs, until: shared.until } } }) });
      const use: DiskUse = { id, stores: lasting.stores, shared: shared !== null, startedOnce: lasting.startedOnce, get forgeX() { return lasting.forgeX; }, bytes: 0, full: false, onChange: null };
      const machine = new WasmBackend({
        fastBoot: true, chamberPicture, ...lasting.options,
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
        keep: async (state) => await lasting.keep(state, machine.history(), (kept) => machine.releaseDisk(kept)) + await storePlastic(plastic()),
        disk: use,
        run: {
          startTime: lasting.startTime, history: () => machine.history(), digest: () => machine.digest(), repeated: shared && machine.replayed(),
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
