// What the visitor's printers wrote to their disks, in the origin private file
// system: one directory per base disk, named by its hash, with the two files
// of disk/changes.ts and a note of the firmware and the recipe. Belongs to the
// base disk, not to a build of the emulator. A Web Lock keeps a disk to one tab.
// SPDX-License-Identifier: GPL-2.0-or-later

import { VERSION } from './boot-files';
import { type EmmcMode, isEmmcMode } from './power-on';
import { DiskChanges, MARK_BYTES, type Moment, StorageFull, type SyncFile } from '../disk/changes';

const DIRECTORY = 'ad5m-disks';
/** What the printer writes to a stick in its port, until the page has taken it over. */
const STICKS = 'ad5m-stick-writes';
/** localStorage: names the one that belongs to the stored stick of this browser. */
export const LENT = 'ad5m-stick-lent';
const DATA = 'data';
const INDEX = 'index';
const NOTE = 'note.json';
/** The browser frees the files of a page that ended a moment later. */
const REOPEN_MS = 5000;

interface SyncHandle extends SyncFile { close(): void }
type SyncCapable = FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncHandle> };

export interface StoredDisk {
  /** Hash of the base disk. */
  id: string;
  /** Firmware of its base, or null for the visitor's own image. */
  version: string | null;
  /** Its note is damaged: version, recipe, forgeX and software are not known, and null here. */
  unnoted?: true;
  /** Recipe of the base as recipeName() names it. null: an own image, or not noted by an earlier version of this page. */
  recipe: string | null;
  /** Version of Forge-X that was on it at its last start. */
  forgeX: string | null;
  /** Version of the official software that was on it at its last start. null: not known, or not noted by an earlier version of this page. */
  software: string | null;
  /** Mode of the eMMC of its printer, noted when the disk was new. Missing: none, as in v1.0.0. */
  emmc?: EmmcMode;
  /** The note names another mode, so a newer version of this page wrote it. Such a printer does not start here, and its note stays as it is. */
  newer?: true;
  /** Wall time of the last write, ms. */
  used: number;
  bytes: number;
  /** Length of the index. */
  length: number;
}

/** The disk was written to after this moment. For a text: a single block can look like the mark that a save leaves. */
export const writtenAfter = (disk: StoredDisk, m: Moment): boolean => disk.length > m.at + MARK_BYTES;

const root = async (create: boolean, name = DIRECTORY) =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create });

/** Whether this window has such a store. Its content can still end with the window. */
export async function canStoreDisks(): Promise<boolean> {
  try {
    // Without a lock two tabs could write to one disk.
    if (!('locks' in navigator)) return false;
    await root(true);
    return true;
  } catch {
    return false;
  }
}

/** In words that say what helps. */
const noRoom = (e: unknown): unknown => (e instanceof DOMException && e.name === 'QuotaExceededError' ? new StorageFull(e) : e);

/** For a dedicated worker. `close` frees the disk for others. */
export async function openChanges(id: string, size: number, slot: 'emmc' | 'usb' = 'emmc'): Promise<{ changes: DiskChanges; close: () => void }> {
  const handles: SyncHandle[] = [];
  const close = () => { for (const h of handles.splice(0)) h.close(); };
  try {
    const all = await root(true, slot === 'usb' ? STICKS : DIRECTORY);
    const dir = await all.getDirectoryHandle(id, { create: true });
    for (const name of [DATA, INDEX]) handles.push(await openSync(await dir.getFileHandle(name, { create: true })));
    const [data, index] = handles;
    if (!data || !index) throw new Error('The stored changes of this disk cannot be opened');
    return { changes: new DiskChanges(data, index, size), close };
  } catch (e) {
    close();
    throw noRoom(e);
  }
}

async function openSync(file: FileSystemFileHandle): Promise<SyncHandle> {
  for (const end = performance.now() + REOPEN_MS; ;) {
    try {
      return await (file as SyncCapable).createSyncAccessHandle();
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'NoModificationAllowedError') || performance.now() > end) throw e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Keeps the writes of a stick for this page, as lockDisk does. */
export const lockStick = (id: string): Promise<() => void> => lockDisk(`stick-${id}`);

/** Whether a stick has left writes behind. */
export const hasStick = async (id: string): Promise<boolean> => {
  try {
    return await (await root(false, STICKS)).getDirectoryHandle(id) !== null;
  } catch {
    return false;
  }
};

/** Frees what sticks have left behind, except in a port of another tab or of the stored stick. */
export async function clearSticks(): Promise<void> {
  try {
    const all = await root(false, STICKS);
    const ids: string[] = [];
    for await (const id of all.keys()) ids.push(id);
    for (const id of ids) {
      const free = id === localStorage.getItem(LENT) ? null : await lockStick(id).catch(() => null);
      if (free) await all.removeEntry(id, { recursive: true }).catch(() => {});
      free?.();
    }
  } catch {
    // None yet, or no storage.
  }
}

/** Called when a machine starts on this disk. */
export async function noteDisk(id: string, note: Pick<StoredDisk, 'version' | 'recipe' | 'forgeX' | 'software' | 'emmc'>): Promise<void> {
  try {
    const dir = await (await root(true)).getDirectoryHandle(id, { create: true });
    const out = await (await dir.getFileHandle(NOTE, { create: true })).createWritable();
    await out.write(JSON.stringify(note));
    await out.close();
  } catch (e) {
    throw noRoom(e);
  }
}

/** Disks with changes. Empty where nothing is stored. */
export async function storedDisks(): Promise<StoredDisk[]> {
  const found: StoredDisk[] = [];
  try {
    const all = await root(false);
    for await (const id of all.keys()) {
      const disk = await look(await all.getDirectoryHandle(id), id).catch(() => null);
      if (disk) found.push(disk);
    }
  } catch {
    // None yet, or refused.
  }
  return found.sort((a, b) => b.used - a.used);
}

async function look(dir: FileSystemDirectoryHandle, id: string): Promise<StoredDisk | null> {
  const data = await (await dir.getFileHandle(DATA)).getFile();
  const index = await (await dir.getFileHandle(INDEX)).getFile();
  if (data.size === 0) return null;
  let version: string | null = null;
  let recipe: string | null = null;
  let forgeX: string | null = null;
  let software: string | null = null;
  let emmc: EmmcMode | undefined;
  let newer = false;
  let noted = false;
  try {
    const note = JSON.parse(await (await (await dir.getFileHandle(NOTE)).getFile()).text()) as Partial<Record<'version' | 'recipe' | 'forgeX' | 'software' | 'emmc', unknown>> | null;
    noted = note !== null && (typeof note.version === 'string' || note.version === null);
    if (typeof note?.version === 'string') version = note.version;
    if (typeof note?.recipe === 'string' && /^[0-9a-f]{12}$/.test(note.recipe)) recipe = note.recipe;
    if (typeof note?.forgeX === 'string' && VERSION.test(note.forgeX)) forgeX = note.forgeX;
    if (typeof note?.software === 'string' && VERSION.test(note.software)) software = note.software;
    if (isEmmcMode(note?.emmc)) emmc = note.emmc;
    else newer = note?.emmc !== undefined;
  } catch {
    // Damaged.
  }
  return { id, version, recipe, forgeX, software, ...(emmc && { emmc }), ...(newer && { newer }), ...(!noted && { unnoted: true }), used: Math.max(data.lastModified, index.lastModified), bytes: data.size + index.size, length: index.size };
}

/** See StoredDisk.newer. */
export class NewerDisk extends Error {
  constructor() { super('This printer was made with a newer version of this page and cannot start here. Its disk stays as it is. Reload the page to get that version.'); }
}

/** Someone deleted the data of this site while a page had the disk. No write succeeds any more, and no visit finds it again. */
export class DiskDeleted extends Error {
  constructor() { super('this browser has deleted what the page had stored, and the disk of the printer with it. The next start makes a new one'); }
}

/** Rejects with DiskDeleted then. The files that are open go on taking writes until the page closes. */
export async function checkDisk(id: string): Promise<void> {
  try {
    await (await (await root(false)).getDirectoryHandle(id)).getFileHandle(INDEX);
  } catch (e) {
    if (e instanceof DOMException && e.name === 'NotFoundError') throw new DiskDeleted();
  }
}

/** For a failed write or pin: what is really wrong if it is not the lack of room that the browser's answer looks like. */
export const whyFailed = (id: string, e: unknown): Promise<unknown> =>
  e instanceof StorageFull ? checkDisk(id).then(() => e, (gone: unknown) => gone) : Promise.resolve(e);

/** Back to the factory state. No machine may run on it: hold its lock. */
export async function resetDisk(id: string): Promise<void> {
  const all = await root(true);
  for (const end = performance.now() + REOPEN_MS; ;) {
    try {
      return await all.removeEntry(id, { recursive: true });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'NotFoundError') return;
      if (performance.now() > end) throw e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Another tab has it. */
export class DiskInUse extends Error {
  constructor() { super('This printer already runs in another tab of this browser. Close it there first, or go on in that tab.'); }
}

/** Whether another tab has it now: to say so before a download. The start itself asks with lockDisk. */
export async function diskInUse(id: string): Promise<boolean> {
  try {
    return (await navigator.locks.query()).held?.some((l) => l.name === lockName(id)) ?? false;
  } catch {
    return false;
  }
}

const lockName = (id: string) => `ad5m-disk-${id}`;

/** Keep the disk for this page. Settles with the way to give it back, rejects with DiskInUse. */
export function lockDisk(id: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    void navigator.locks.request(lockName(id), { ifAvailable: true }, (lock) => {
      if (!lock) {
        reject(new DiskInUse());
        return undefined;
      }
      return new Promise<void>((free) => { resolve(free); });
    }).catch(reject);
  });
}
