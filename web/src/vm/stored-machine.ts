// A machine whose disk lasts: brings together the stored changes of its disk,
// the saved machine that belongs to one state of them, and the start options.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { NextStart, Obstacle, Replay, WasmBackendOptions } from '../twin/wasm-backend';
import { fingerAfter, type Input, type Place } from '../twin/command-ring';
import { ad5mMachine, CARD_BYTES } from './ad5m';
import type { StoreStart } from './disk-worker';
import { takesSeed } from '../disk/seed';
import { type DiskSource, openDisk } from './disk-source';
import { canStoreDisks, lockDisk, NewerDisk, noteDisk, resetDisk, storedDisks } from './disk-store';
import { type BootFiles, readBootFiles } from './boot-files';
import { type EmmcMode, noteOf, type PowerOn, powerOnOf, startFor } from './power-on';
import { readStoredBoot, type SavedState, type StartListeners, type Vm } from './machine';
import { type About, dropState, keptState, loadState, stateKey, type StateNote, storeState } from './state-store';

export interface StoredMachineOptions {
  moduleUrl: string;
  /** The module that saved the machine to go on with, if that is another one, which this one replaces. */
  savedBy?: string | undefined;
  disk: DiskSource;
  /** Hash of the base disk: names its changes. */
  id: string;
  /** Firmware of the base disk, or null for the visitor's own image. */
  version: string | null;
  /** Its recipe, to find the base again after a new release. See StoredDisk. */
  recipe?: string | null;
  eboardBoot?: Uint8Array;
  /** Mode of the eMMC that this emulator has: for a new printer. A link, a saved machine and a kept disk have their own. */
  emmc?: EmmcMode | undefined;
  /** This emulator has PowerOn.timed: for every start but that of a link or a saved machine. */
  timed?: true | undefined;
  /** This emulator has PowerOn.cpuSpeed: for every start but that of a link or a saved machine. */
  cpuSpeed?: true | undefined;
  /** See Start in power-on.ts. */
  earlier?: boolean;
  icount?: string;
  extraArgs?: readonly string[];
  /** Go on from the saved machine, if there is one for this build and disk. Later writes to the disk are dropped. */
  restore: boolean;
  /** Repeat this run instead, on the base disk. The visitor's own disk is left alone, and nothing is stored. */
  repeat?: PowerOn & { startTime: number; replay: Replay };
  /** What is loaded for the boot files. */
  on?: StartListeners;
}
export interface StoredMachine extends PowerOn {
  options: Pick<WasmBackendOptions, 'moduleUrl' | 'args' | 'files' | 'disk' | 'store' | 'resumeFrom' | 'again' | 'before' | 'finger' | 'replay'>;
  /** See BootFiles, at power on. null: not known, because the disk is not stored. */
  startedOnce: boolean | null;
  /** Its version on the disk at the last start, null without it. undefined: not known, because the disk is not stored. */
  readonly forgeX: string | null | undefined;
  /** See BootFiles, at the last start. undefined: not known, because the disk is not stored. */
  readonly software: string | null | undefined;
  /** The printer's clock at power on, ms. */
  startTime: number;
  restored: boolean;
  /** What the guest writes outlives the machine. */
  stores: boolean;
  /** Instead, the window could store it, but this machine was saved with its written disk in itself, as one of a link is. */
  apart: boolean;
  /**
   * Keep this machine instead of an earlier one, and return its size. `release` is Vm.releaseDisk: the disk then only
   * keeps the state that belongs to it.
   */
  keep(state: SavedState, about: About, history: readonly Input[] | Obstacle, finger: Place | null, release: (kept: SavedState['moment']) => void): Promise<number>;
  /** Give the disk to other tabs. Once nothing uses it any more. */
  free(): void;
}

/** Rejects with DiskInUse if another tab has the disk, and with NewerDisk if this page is too old for it. */
export async function storedMachine(o: StoredMachineOptions): Promise<StoredMachine> {
  const stores = !o.repeat && await canStoreDisks();
  const free = stores ? await lockDisk(o.id) : () => {};
  try {
    return await open(o, stores, free);
  } catch (e) {
    free();
    throw e;
  }
}

/** Only the state of the disk that a saved machine needs. */
function momentOf(note: StateNote | null, id: string) {
  return note?.disk?.id === id ? note.disk.moment : null;
}

/** The same of the machine that is kept now. undefined: it cannot be read, so its state must stay. */
const keptMoment = (id: string) => keptState().then((note) => momentOf(note, id), () => undefined);

/**
 * Stores a machine and returns its size. The disk `id` keeps the state that `note` names; afterwards it only keeps that
 * of the machine that is stored then. After a failure it would else hold on to more of the room that is missing.
 */
export async function storeWithDisk(id: string, key: string, data: Uint8Array, note: StateNote, release: (kept: SavedState['moment']) => void): Promise<number> {
  try {
    const bytes = await storeState(key, data, note);
    release(momentOf(note, id));
    return bytes;
  } catch (e) {
    const kept = await keptMoment(id);
    if (kept !== undefined) release(kept);
    throw e;
  }
}

/** Whether QEMU was started with the same files. What boot0 and U-Boot start they read from the disk at every restart. */
function sameBoot(a: BootFiles, b: BootFiles, direct: boolean): boolean {
  const parts = (f: BootFiles) => [...(direct ? [f.kernel, f.dtb, f.logo] : []), f.controllers?.mainboard, f.controllers?.eboard];
  const other = parts(b);
  return parts(a).every((p, i) => {
    const q = other[i];
    return p && q ? p.length === q.length && p.every((v, k) => v === q[k]) : !p && !q;
  });
}

const NOTHING = new Uint8Array();
const NO_BOOT = { kernel: NOTHING, dtb: NOTHING, logo: NOTHING, controllers: { mainboard: NOTHING, eboard: NOTHING }, forgeX: null, software: null, startedOnce: false, boot0: true };

async function open(o: StoredMachineOptions, canStore: boolean, free: () => void): Promise<StoredMachine> {
  let startTime = o.repeat?.startTime ?? Date.now();
  const plain = {
    disk: o.disk, ...(o.eboardBoot && { eboardBoot: o.eboardBoot }), ...(o.icount && { icount: o.icount }),
    ...(o.extraArgs && { extraArgs: o.extraArgs }),
  };
  // The time and the content of the disk are not part of the name: the note has the one, the moment stands for the other.
  const keyOf = async ({ direct, emmc, timed, cpuSpeed }: PowerOn, module = o.moduleUrl) => await stateKey(module, [o.id, ...(await ad5mMachine({ ...plain, direct, emmc, timed, cpuSpeed, startTime: new Date(0), boot: NO_BOOT })).args]);
  const last = o.restore && !o.repeat ? await keptState().catch(() => null) : null;
  let saved = last && await loadState(await keyOf(powerOnOf(last), o.savedBy));
  // It needs the stored disk that belongs to it.
  if (saved?.note.disk && (!canStore || !momentOf(saved.note, o.id))) saved = null;
  if (saved) startTime = saved.note.startTime;
  // A machine that was saved with its written disk goes on like that.
  const stores = canStore && !(saved && saved.note.disk === null);
  const store: StoreStart | undefined = stores
    ? { id: o.id, size: CARD_BYTES, kept: await keptMoment(o.id) } : undefined;
  const moment = saved && momentOf(saved.note, o.id);
  const known = stores ? (await storedDisks()).find((d) => d.id === o.id) ?? null : null;
  // Before anything opens the disk or writes its note.
  if (known?.newer) throw new NewerDisk();
  const kept = saved ? null : known;
  const before = saved ? saved.note.history : kept ? 'disk' as const : [];
  const finger = saved && (saved.note.finger ?? (typeof before === 'object' ? fingerAfter(before) : null) ?? null);
  let boot = store ? await readStoredBoot(o.disk, { ...store, ...(moment && { returnTo: moment }) }, o.on) : null;
  const base = boot ?? await readBootFiles(await openDisk(o.disk));
  const start = startFor({ repeat: o.repeat, saved: saved?.note ?? null, earlier: o.earlier ?? false, boot0: base.boot0, takes: takesSeed(o.disk), kept, emmc: o.emmc, timed: o.timed, cpuSpeed: o.cpuSpeed });
  const { direct, seed, emmc, timed, cpuSpeed } = start;
  const key = await keyOf(start);
  const disk: DiskSource = { ...o.disk, ...(seed !== undefined && { seed }) };
  const parts = (b: BootFiles) => ad5mMachine({ ...plain, disk, direct, emmc, timed, cpuSpeed, startTime: new Date(startTime), boot: b });
  const first = await parts(base);
  // An emulator without the mode does not take it from the printer.
  const noted = known ? known.emmc : emmc;
  const note = (b: BootFiles | null) => noteDisk(o.id, { version: o.version, recipe: o.recipe ?? null, forgeX: b?.forgeX ?? null, software: b?.software ?? null, ...(noted && { emmc: noted }) });
  if (stores) {
    await note(boot);
    // Without it the browser may delete the disk when it needs room. It can ask the visitor, so nobody waits.
    void navigator.storage.persist?.().catch(() => false);
  }
  const again = async (vm: Vm, ranMs: number): Promise<NextStart | null> => {
    // Without a store the written disk is in the machine and ends with it.
    if (!store || !boot) return null;
    const now = await vm.readBoot();
    // A restart needs no room where nothing has changed.
    if (now.forgeX !== boot.forgeX || now.software !== boot.software) await note(now);
    const same = sameBoot(boot, now, direct);
    boot = now;
    if (same) return null;
    startTime += ranMs;
    const { args, files } = await parts(boot);
    return { args, ...(files && { files }), store: { ...store, kept: await keptMoment(o.id) } };
  };
  return {
    options: { moduleUrl: o.moduleUrl, ...first, ...(store && { store }), ...(saved && { resumeFrom: saved.state }), again, before, finger,
      ...(o.repeat && { replay: o.repeat.replay }) },
    startTime,
    ...start,
    startedOnce: boot?.startedOnce ?? null,
    get forgeX() { return boot?.forgeX; },
    get software() { return boot?.software; },
    restored: saved !== null,
    stores,
    apart: canStore && !stores,
    async keep({ data, moment: at }, about, history, finger, release) {
      return storeWithDisk(o.id, key, data, { startTime, disk: at && { id: o.id, moment: at }, history, finger, about, ...noteOf(start) }, release);
    },
    free,
  };
}

/**
 * Delete the changes of a disk and a saved machine that depends on them. The
 * disk is its base again then. Rejects with DiskInUse while a tab uses it.
 * Returns whether there was such a machine.
 */
export async function resetToBase(id: string): Promise<boolean> {
  const free = await lockDisk(id);
  try {
    const needed = await keptMoment(id);
    if (needed === undefined) throw new Error('The saved state cannot be read now, and it may need this disk. Reload the page and try again, or delete the saved state first.');
    // First: without its disk the machine could not go on.
    if (needed) await dropState();
    await resetDisk(id);
    return needed !== null;
  } finally {
    free();
  }
}
