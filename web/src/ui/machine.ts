// Starts the machine that runs in this browser. What the page showed before
// goes on until the firmware draws its first picture, or until the visitor
// wants to see the start.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PickedDisk } from '../disk/recipe-disk';
import { fetchBytes } from '../fetch-bytes';
import type { TimedRecords } from '../scene/timeline';
import type { TwinBackend } from '../twin/backend';
import { Ad5mBootStage as Stage } from '../twin/layout.gen';
import type { DiskRead } from '../vm/disk-ring';
import { loadState, stateKey, storeState } from '../vm/state-store';
import { loadPlastic, storePlastic } from './plastic-store';
import type { OpeningView } from '../twin/opening';
import type { UsbPort } from './stick';

/** By Ad5mBootStage. */
export const STAGES = ['Off', 'Boot ROM', 'Boot0', 'U-Boot', 'Kernel', 'System', 'Screen', 'Klipper'] as const;
const POLL_MS = 500;
const LOG_BYTES = 1 << 20;

/** Boot stages that the twin takes from the guest. The last one is not yet "ready"; no event tells that. */
const STEPS: readonly (readonly [stage: number, name: string])[] = [
  [Stage.AD5M_STAGE_KERNEL, 'The kernel runs'],
  [Stage.AD5M_STAGE_USERSPACE, 'The system starts its programs'],
  [Stage.AD5M_STAGE_UI, 'The printer\'s program draws on the display'],
  [Stage.AD5M_STAGE_KLIPPER, 'Klipper has set up both controller boards and is ready a few seconds later'],
];

export interface Machine extends Omit<TwinBackend, 'dispose'>, UsbPort {
  /** Settles when the disk is no longer read. */
  dispose(): Promise<void>;
}

/** A machine for one disk. */
export interface Made {
  machine: Machine;
  /** It goes on from the saved state. */
  restored: boolean;
  /** The print on its bed when it was saved. */
  plastic: TimedRecords | null;
  /** Its present state. The machine is paused after it and may be after a failure. */
  read: () => Promise<Uint8Array>;
  /** Stores that state for a later visit in place of an earlier one and returns the size. */
  keep: (state: Uint8Array) => Promise<number>;
}

export interface Maker {
  /** With `restore`, from the saved state if that belongs to this disk. */
  make(disk: PickedDisk, restore: boolean): Promise<Made>;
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
}

export class BrowserMachine {
  /** The start got further, ended or failed. */
  onChange: (() => void) | null = null;
  /** The disk is an image of the visitor, whose firmware may be any. */
  own = false;
  /** Why the last start failed, or null. */
  failure: string | null = null;
  /**
   * A machine was started on this page. Stopping it does not give its memory
   * back: Emscripten's Atomics.waitAsync on it stays pending in the browser.
   * Only a new page does.
   */
  spent = false;
  private attempt: Attempt | null = null;

  constructor(
    private readonly view: Pick<OpeningView, 'attachLive' | 'report'>,
    private readonly maker: Maker,
    private readonly now: () => number = () => performance.now(),
  ) {}

  progress(): Progress | null {
    const a = this.attempt;
    if (!a) return null;
    const s = a.machine?.snapshot() ?? null;
    return {
      doing: a.doing,
      waited: (this.now() - a.since) / 1000,
      steps: STEPS.map(([, name], i) => ({ name, at: a.seen[i] === undefined ? null : (a.seen[i] - a.since) / 1000 })),
      own: s && { time: Number(s.vtimeNs / 1_000_000n) / 1000, speed: s.timeRatio },
      shown: a.shown,
      done: finished(a),
      restored: a.wanted && a.made ? a.made.restored : null,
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
  async start(disk: PickedDisk, restore = false): Promise<void> {
    await this.stop();
    const mine: Attempt = { machine: null, made: null, wanted: restore, since: this.now(), seen: [], doing: 'Reading the disk', shown: false, timer: null };
    this.attempt = mine;
    this.failure = null;
    this.own = disk.kind === 'blob';
    this.onChange?.();
    try {
      const made = await this.maker.make(disk, restore);
      const { machine } = made;
      if (this.attempt !== mine) return void (await machine.dispose());
      mine.made = made;
      mine.machine = machine;
      mine.timer = setInterval(() => this.poll(mine), POLL_MS);
      this.spent = true;
      await machine.start();
    } catch (err) {
      this.fail(mine, err instanceof Error ? err.message : String(err));
    }
  }

  /** Show the machine now, before it has a picture. */
  show(): void {
    const a = this.attempt;
    if (!a?.machine || a.shown) return;
    a.shown = true;
    this.view.attachLive(a.machine);
    this.onChange?.();
  }

  /** Settles when nothing reads the disk any more. */
  async stop(): Promise<void> {
    const a = this.attempt;
    if (!a) return;
    this.attempt = null;
    if (a.timer !== null) clearInterval(a.timer);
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
      return;
    }
    const stage = machine.snapshot()?.bootStage ?? 0;
    // A stage can pass between two looks.
    for (let i = mine.seen.length; i < STEPS.length && STEPS[i]![0] <= stage; i++) mine.seen.push(this.now());
    if (st.phase === 'loading') {
      mine.doing = `${st.label}${amount(st.done, st.total)}`;
    } else mine.doing = STAGES[stage] ?? String(stage);
    if (stage >= Stage.AD5M_STAGE_UI) this.show();
    if (finished(mine) && mine.timer !== null) clearInterval(mine.timer);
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
 * `dir` is the directory with the QEMU module and the boot program of the head
 * board. `chamberPicture` makes what the printer's camera sees, `plastic` is
 * the print on the bed.
 */
export function machineMaker(dir: string, chamberPicture: () => Promise<Uint8Array>, plastic: () => TimedRecords | null): Maker {
  const moduleUrl = `${dir}qemu-system-arm.js`;
  return {
    build: () => stateKey(moduleUrl, []),
    async make(disk, restore) {
      // Only visitors who start a machine load its code.
      const [{ WasmBackend }, { ad5mMachine }, { openDisk }, eboardBoot] = await Promise.all([
        import('../twin/wasm-backend'), import('../vm/ad5m'), import('../vm/disk-source'), fetchBytes(`${dir}eboard_iap_64k.bin`),
      ]);
      const parts = await ad5mMachine({ disk, eboardBoot: new Uint8Array(eboardBoot) });
      const key = await stateKey(moduleUrl, [...parts.args, await diskName(disk, (await openDisk(disk)).read)]);
      const saved = restore ? await loadState(key) : null;
      const options = { moduleUrl, fastBoot: true, chamberPicture, ...parts, ...(saved && { resumeFrom: saved }) };
      const machine = new WasmBackend(options);
      fromPowerOn(machine);
      return {
        machine,
        restored: saved !== null,
        plastic: saved && await loadPlastic(),
        read: () => machine.saveState(),
        keep: async (state) => await storeState(key, state) + await storePlastic(plastic()),
      };
    },
  };
}

/** Why the machine cannot run here, in words for someone who does not know the feature. */
export function unfit(missing: string): string {
  const what = `The live machine cannot run in this browser. It lacks ${missing}, which the emulator needs.`;
  return missing.startsWith('cross-origin')
    ? `${what} Reload the page once. If this text comes back, use a normal window instead of a private one or one inside another app.`
    : `${what} An up-to-date Chrome, Edge or other Chromium browser has it.`;
}
