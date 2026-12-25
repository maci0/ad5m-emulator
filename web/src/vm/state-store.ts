// Keeps one saved machine in the origin private file system, compressed.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Moment } from '../disk/changes';
import type { Input, Place } from '../twin/command-ring';
import { impatient, type Patience } from '../fetch-bytes';
import type { Obstacle } from '../twin/wasm-backend';
import { VERSION } from './boot-files';
import { type NotedPowerOn, readPowerOn } from './power-on';
import { emulatorName } from './emulator';

const DIRECTORY = 'ad5m-vm';
/** Held while a machine is stored or deleted: another tab would take the unfinished files for left ones. */
const LOCK = 'ad5m-vm-store';
/** Tells the tabs of this browser that a machine was stored or deleted. */
const CHANGES = 'ad5m-vm-store';

/** What the page tells the visitor of a saved machine. */
export interface About {
  /** Firmware of its base disk, or null for the visitor's own image, which has to be chosen again. */
  version: string | null;
  /** Version of the official software on its disk. Missing if it is not known, and in the notes of earlier versions of this page. */
  software?: string;
  /** Wall time of the save, ms. */
  at: number;
  /** The machine's own clock, s. */
  own: number;
  /** Maker.build() of the emulator that saved it. */
  build: string;
  /** Recipe of its disk as recipeName() names it. null: an own image, or not noted by an earlier version of this page. */
  recipe: string | null;
}

export function readAbout(v: unknown): About | null {
  const { version, software, at, own, build, recipe } = (v ?? {}) as Partial<Record<keyof About, unknown>>;
  if (version !== null && typeof version !== 'string') return null;
  if (typeof at !== 'number' || typeof own !== 'number' || typeof build !== 'string') return null;
  return { version, ...(typeof software === 'string' && VERSION.test(software) && { software }), at, own, build, recipe: typeof recipe === 'string' ? recipe : null };
}

/** What a saved machine goes with. */
export interface StateNote extends NotedPowerOn {
  /** The printer's clock at power on, ms. The machine must be started with the same. */
  startTime: number;
  /** The disk in disk-store.ts and its state at that moment. null: the machine holds what it wrote. */
  disk: { id: string; moment: Moment } | null;
  /** See WasmBackend.history(). */
  history: readonly Input[] | Obstacle;
  /** Where a finger was on the display. Missing in the notes of earlier versions of this page. */
  finger?: Place | null;
  /** A later version of this page wrote it, with facts or values that this one does not know. It is kept, and does not go on here. */
  foreign?: true;
  /** Missing in the notes of earlier versions of this page, which kept it in localStorage only. */
  about?: About;
}

const hex = async (data: BufferSource) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Name for a saved machine. QEMU can only load a state into the same build
 * with the same arguments, so both go into the key.
 */
export async function stateKey(moduleUrl: string, args: readonly string[], net: Patience = impatient()): Promise<string> {
  const id = [await emulatorName(moduleUrl, net), ...args].join('\0');
  return (await hex(new TextEncoder().encode(id))).slice(0, 24);
}

/** A private window, or a browser set to store nothing. */
export class StorageRefused extends Error {
  constructor(cause?: unknown) {
    super('This browser window does not let the page store anything. A normal window does.', { cause });
  }
}

/** Calls `use` with the directory of the states under the lock. It is opened there: another tab can delete it before. */
async function locked<T>(mode: LockMode, use: (dir: FileSystemDirectoryHandle) => Promise<T>): Promise<T> {
  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch (e) {
    throw new StorageRefused(e);
  }
  return await navigator.locks.request(LOCK, { mode }, async () => await use(await root.getDirectoryHandle(DIRECTORY, { create: true })));
}

/** The browser has no room for a machine. The one that was kept before is still there. */
export class StateFull extends Error {
  constructor(earlier: boolean, cause?: unknown) {
    super(`This browser has no room for it.${earlier ? ' The state that you saved before is still there.' : ''} Make room, for example by deleting files on this computer, and try again.`, { cause });
  }
}

/**
 * Files of one machine: NAME.part is the state, NAME.ok the note. The note is written last, and without a whole one the
 * state is incomplete. NAME is KEY-NUMBER, and the highest number counts. Earlier versions of this page left it out.
 */
interface Kept { name: string; key: string; number: number; note: StateNote }

async function newest(dir: FileSystemDirectoryHandle): Promise<Kept | null> {
  let found: Kept | null = null;
  for await (const file of dir.keys()) {
    const [, name, key, digits = '0'] = /^(([^.-]+)(?:-(\d+))?)\.ok$/.exec(file) ?? [];
    const number = Number(digits);
    if (name === undefined || key === undefined || (found && number <= found.number)) continue;
    const note = readNote(await (await (await dir.getFileHandle(file)).getFile()).text());
    if (note) found = { name, key, number, note };
  }
  return found;
}

/** Deletes all but this one. What cannot be deleted now goes with the next. */
async function keepOnly(dir: FileSystemDirectoryHandle, kept: Pick<Kept, 'name'> | null): Promise<void> {
  const names: string[] = [];
  for await (const file of dir.keys()) if (file !== `${kept?.name}.ok` && file !== `${kept?.name}.part`) names.push(file);
  // The notes first: one without its state would count.
  for (const file of names.sort()) await dir.removeEntry(file).catch(() => {});
}

/** Takes the place of every earlier state, which is there until this one is complete. Returns the stored size. */
export async function storeState(key: string, state: Uint8Array, note: StateNote): Promise<number> {
  return await locked('exclusive', async (dir) => {
    const old = await newest(dir);
    await keepOnly(dir, old);
    const name = `${key}-${(old?.number ?? 0) + 1}`;
    try {
      const part = await dir.getFileHandle(`${name}.part`, { create: true });
      await new Blob([state as Uint8Array<ArrayBuffer>]).stream()
        .pipeThrough(new CompressionStream('gzip')).pipeTo(await part.createWritable());
      const ok = await (await dir.getFileHandle(`${name}.ok`, { create: true })).createWritable();
      await ok.write(noteText(note));
      await ok.close();
      await keepOnly(dir, { name });
      changed();
      return (await part.getFile()).size;
    } catch (e) {
      await keepOnly(dir, old);
      throw e instanceof DOMException && e.name === 'QuotaExceededError' ? new StateFull(old !== null, e) : e;
    }
  });
}

/** Waits while another tab stores one. */
const look = <T>(use: (dir: FileSystemDirectoryHandle, kept: Kept | null) => Promise<T>): Promise<T> =>
  locked('shared', async (dir) => await use(dir, await newest(dir)));

/** null: none, or it cannot be loaded. */
export const loadState = (key: string): Promise<{ state: Uint8Array; note: StateNote } | null> => look(async (dir, kept) => {
  if (kept?.key !== key || kept.note.foreign) return null;
  const file = await (await dir.getFileHandle(`${kept.name}.part`)).getFile();
  return { note: kept.note, state: new Uint8Array(await new Response(
    file.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()) };
}).catch(() => null);

/**
 * The note of the machine that is kept, whatever build and disk it belongs to, or null. Rejects if that cannot be told
 * now, with StorageRefused where this window stores nothing.
 */
export const keptState = (): Promise<StateNote | null> => look(async (_, kept) => kept?.note ?? null);

function changed(): void {
  const all = new BroadcastChannel(CHANGES);
  all.postMessage(null);
  all.close();
}

/** Calls after every change of the kept machine, by this tab or another. */
export function onStateChange(fn: () => void): void {
  new BroadcastChannel(CHANGES).onmessage = fn;
}

/** JSON with the times of the inputs as text: they are longer than a number. */
export const noteText = (n: StateNote): string => JSON.stringify(n, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v));

function readHistory(v: unknown): StateNote['history'] | null {
  if (v === 'disk' || v === 'stick' || v === 'restart' || v === 'camera') return v;
  if (!Array.isArray(v)) return null;
  const word = (w: unknown): w is number => typeof w === 'number' && Number.isInteger(w) && w >= 0 && w <= 0xffffffff;
  const out: Input[] = [];
  for (const i of v as ({ at?: unknown; op?: unknown; words?: unknown } | null)[]) {
    if (typeof i?.at !== 'string' || !/^\d{1,18}$/.test(i.at) || !word(i.op) || !Array.isArray(i.words) || !i.words.every(word)) return null;
    out.push({ at: BigInt(i.at), op: i.op, words: i.words });
  }
  return out;
}

function readPlace(v: unknown): Pick<StateNote, 'finger'> {
  if (v === null) return { finger: null };
  const { x, y } = (v ?? {}) as { x?: unknown; y?: unknown };
  const pixel = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < 4096;
  return pixel(x) && pixel(y) ? { finger: { x, y } } : {};
}

const FIELDS: ReadonlySet<string> = new Set(['startTime', 'disk', 'history', 'finger', 'about', 'direct', 'seed', 'emmc', 'timed', 'cpuSpeed'] satisfies (keyof StateNote)[]);

/** null for the note of an earlier version of this page. */
export function readNote(text: string): StateNote | null {
  try {
    const v = JSON.parse(text) as { startTime?: unknown; history?: unknown; finger?: unknown; about?: unknown; direct?: unknown; seed?: unknown; emmc?: unknown; timed?: unknown; cpuSpeed?: unknown; disk?: { id?: unknown; moment?: { at?: unknown; sum?: unknown } } | null } | null;
    if (typeof v?.startTime !== 'number' || !Number.isFinite(v.startTime)) return null;
    const history = readHistory(v.history);
    if (!history) return null;
    const about = readAbout(v.about);
    const start = readPowerOn(v);
    const foreign = !start || Object.keys(v).some((k) => !FIELDS.has(k));
    const more = { ...readPlace(v.finger), ...start, ...(foreign && { foreign }), ...(about && { about }) };
    if (v.disk === null) return { startTime: v.startTime, disk: null, history, ...more };
    const id = v.disk?.id;
    const at = v.disk?.moment?.at;
    const sum = v.disk?.moment?.sum;
    if (typeof id !== 'string' || typeof at !== 'number' || typeof sum !== 'number') return null;
    return { startTime: v.startTime, disk: { id, moment: { at, sum } }, history, ...more };
  } catch {
    return null;
  }
}

export async function dropState(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await navigator.locks.request(LOCK, () => root.removeEntry(DIRECTORY, { recursive: true }).catch(() => {}));
  changed();
}
