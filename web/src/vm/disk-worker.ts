// Dedicated worker that feeds the ad5m-chunk block driver.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Patience, type Trouble } from '../fetch-bytes';
import { type DiskChanges, type Moment, SECTOR, StorageFull } from '../disk/changes';
import { type BootFiles, readBootFiles } from './boot-files';
import { BridgeWord } from './bridge';
import { type DiskRead, type DiskWrite, serveDisk } from './disk-ring';
import { type DiskSource, openDisk } from './disk-source';
import { checkDisk, DiskDeleted, openChanges, whyFailed } from './disk-store';

export interface StoreStart {
  /** Name of the disk in disk-store.ts. The page holds its lock. */
  id: string;
  /** Size of the card. */
  size: number;
  /** Drop what was written after this moment, which must be stored. */
  returnTo?: Moment;
  /** The moment of the saved machine that is kept, if it is stored. The space of others is freed. undefined: not known, so none is. */
  kept: Moment | null | undefined;
}
export interface DiskWorkerStart {
  type: 'start';
  memory: ArrayBufferLike;
  bridge: number;
  slot: 'emmc' | 'usb';
  source: DiskSource;
  /** Where writes go. Without it QEMU keeps them in its memory. */
  store?: StoreStart;
}
export type DiskWorkerRequest =
  | DiskWorkerStart
  /** Read what a machine starts with from the changed disk. Answered with `boot`. Without a disk, it is that of the running machine. */
  | { type: 'boot'; disk?: { source: DiskSource; store: StoreStart } }
  /** A part of the disk with all that was written. Answered with `part`. Without `stick`, a left one, it is that of the running machine. */
  | { type: 'read'; offset: number; length: number; stick?: { source: DiskSource; store: StoreStart } }
  /** Ends the service. Answered with `stopped` after the last request. */
  | { type: 'stop' }
  /** Try the write again that found no room, and the downloads that failed. */
  | { type: 'retry' }
  /** Keep the present state of the disk. Answered with `pinned`. The machine must be paused. */
  | { type: 'pin' }
  | { type: 'release'; kept: Moment | null };
export type DiskWorkerMessage =
  | { type: 'boot'; files: BootFiles | null; error?: string }
  | { type: 'part'; data: Uint8Array | null; error?: string }
  | { type: 'read'; bytes: number }
  /** Bytes of the disk that came over the network. */
  | { type: 'loaded'; bytes: number }
  /** What keeps a download from going on, or null. A read waits for it, and the machine with it. */
  | { type: 'trouble'; trouble: Trouble | null }
  /** Writes are taken from now on. */
  | { type: 'stored'; bytes: number }
  /** A write found no room. The machine stands still until `retry` succeeds, which `stored` tells. */
  | { type: 'full' }
  /** The stored disk is not there any more. The machine stands still for good. */
  | { type: 'gone'; message: string }
  | { type: 'pinned'; moment: Moment | null; error?: string }
  /** One request failed; the guest sees an I/O error. */
  | { type: 'error'; message: string }
  /** The source cannot be opened. Nothing will be answered. */
  | { type: 'failed'; message: string }
  | { type: 'stopped' };

/** A machine that runs may be alone: a download that finally failed is tried again without the visitor. */
const BY_ITSELF_MS = 30_000;

const post = (m: DiskWorkerMessage) => { self.postMessage(m); };

/** After the last write, until the host is told to write its cache to the medium. */
const FLUSH_MS = 1000;
/** Between two reports of the size. */
const REPORT_MS = 1000;

/** The card is larger than its image, because its size is a power of two. */
async function readPadded(
  { size, read }: { size: number; read: DiskRead }, offset: number, length: number,
): Promise<Uint8Array> {
  const count = Math.max(0, Math.min(length, size - offset));
  if (count === 0) return new Uint8Array(length);
  const data = await read(offset, count);
  post({ type: 'read', bytes: data.length });
  if (data.length !== count || count === length) return data;
  const out = new Uint8Array(length);
  out.set(data);
  return out;
}

const stop = new AbortController();
let served: Promise<void> = Promise.resolve();
let changes: DiskChanges | null = null;
/** Name of the disk of `changes`. */
let stored = '';
let retry: () => void = () => {};
const net = new Patience((trouble) => post({ type: 'trouble', trouble }), stop.signal, BY_ITSELF_MS);
const loaded = (bytes: number) => post({ type: 'loaded', bytes });

/** `waits`: the machine stands still while there is no room. Else the write fails. */
function writer(id: string, store: DiskChanges, waits: boolean): DiskWrite {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let told = -REPORT_MS;
  let waiting = false;
  const later = () => {
    timer = null;
    // `stored` would say that there is room again.
    if (waiting) return;
    // A failure here shows again in the next write.
    try { store.flush(); } catch { /* no room */ }
    told = performance.now();
    post({ type: 'stored', bytes: store.stored });
  };
  return async (offset, data) => {
    for (let full = false; ;) {
      try {
        if (data instanceof Uint8Array) store.write(offset, data);
        else store.erase(offset, data.erased);
        store.commit();
        if (full || performance.now() - told > REPORT_MS) {
          told = performance.now();
          post({ type: 'stored', bytes: store.stored });
        }
        break;
      } catch (e) {
        if (!(e instanceof StorageFull) || !waits) throw e;
        full = true;
        waiting = true;
        const again = new Promise<void>((r) => { retry = r; });
        const why = await whyFailed(id, e);
        post(why instanceof DiskDeleted ? { type: 'gone', message: why.message } : { type: 'full' });
        await again;
        waiting = false;
      }
    }
    timer ??= setTimeout(later, FLUSH_MS);
  };
}

async function open(store: StoreStart, slot: 'emmc' | 'usb' = 'emmc'): ReturnType<typeof openChanges> {
  const opened = await openChanges(store.id, store.size, slot);
  try {
    if (store.returnTo) opened.changes.returnTo(store.returnTo);
    if (store.kept !== undefined) opened.changes.release(store.kept && opened.changes.has(store.kept) ? store.kept : null);
  } catch (e) {
    opened.close();
    throw e;
  }
  return opened;
}

/** Serves the running machine, or reads a left stick. */
let current: DiskRead | null = null;
let closeStick = () => {};

async function openStick({ source, store }: { source: DiskSource; store: StoreStart }): Promise<DiskRead> {
  const disk = await openDisk(source, net, loaded);
  const { changes: left, close } = await open(store, 'usb');
  closeStick = close;
  return (offset, length) => left.read(offset, length, (o, n) => readPadded(disk, o, n));
}

/** The readers of files ask for any length. */
const anyLength = (read: DiskRead): DiskRead => async (offset, length) => {
  const from = offset - offset % SECTOR;
  const to = Math.ceil((offset + length) / SECTOR) * SECTOR;
  return (await read(from, to - from)).slice(offset - from, offset - from + length);
};
const bootOf = (read: DiskRead) => readBootFiles({ read: anyLength(read) });

async function boot(other?: { source: DiskSource; store: StoreStart }): Promise<void> {
  let close = () => {};
  try {
    let read = current;
    if (other) {
      const disk = await openDisk(other.source, net, loaded);
      const opened = await open(other.store);
      close = opened.close;
      read = (offset, length) => opened.changes.read(offset, length, (o, n) => readPadded(disk, o, n));
    }
    if (!read) throw new Error('No disk is open');
    post({ type: 'boot', files: await bootOf(read) });
  } catch (e) {
    post({ type: 'boot', files: null, error: e instanceof Error ? e.message : String(e) });
  } finally {
    close();
  }
}

async function serve({ memory, bridge, slot, source, store }: DiskWorkerStart): Promise<void> {
  let close = () => {};
  try {
    const disk = await openDisk(source, net, loaded);
    const base: DiskRead = (offset, length) => readPadded(disk, offset, length);
    let read = base;
    let write: DiskWrite | undefined;
    if (store) {
      const opened = await open(store, slot);
      close = opened.close;
      const mine = changes = opened.changes;
      stored = store.id;
      read = (offset, length) => mine.read(offset, length, base);
      // A full browser is no reason to stop the printer for its stick.
      write = writer(store.id, mine, slot === 'emmc');
      current = read;
      post({ type: 'stored', bytes: mine.stored });
    }
    const words = new Int32Array(memory, bridge);
    const word = slot === 'usb' ? BridgeWord.usbAddr : BridgeWord.diskAddr;
    // QEMU sets it when it opens the drive.
    while (Atomics.load(words, word) === 0) {
      if (stop.signal.aborted) return;
      await new Promise((r) => setTimeout(r, 2));
    }
    await serveDisk(memory, Atomics.load(words, word) >>> 0, read,
      (e) => post({ type: 'error', message: e.message }), stop.signal, write);
    changes?.flush();
  } catch (e) {
    post({ type: 'failed', message: e instanceof Error ? e.message : String(e) });
  } finally {
    changes = current = null;
    close();
  }
}

self.onmessage = async (ev: MessageEvent<DiskWorkerRequest>) => {
  const m = ev.data;
  switch (m.type) {
    case 'start':
      served = serve(m);
      break;
    case 'boot':
      await boot(m.disk);
      break;
    case 'read':
      try {
        if (m.stick) current ??= await openStick(m.stick);
        if (!current) throw new Error('No disk is open');
        post({ type: 'part', data: await anyLength(current)(m.offset, m.length) });
      } catch (e) {
        post({ type: 'part', data: null, error: e instanceof Error ? e.message : String(e) });
      }
      break;
    case 'stop':
      stop.abort();
      await served;
      closeStick();
      post({ type: 'stopped' });
      break;
    case 'retry':
      retry();
      net.again();
      break;
    case 'pin':
      try {
        // A saved machine needs its disk on the next visit.
        if (changes) await checkDisk(stored);
        post({ type: 'pinned', moment: changes?.pin() ?? null });
      } catch (e) {
        const why = await whyFailed(stored, e);
        post({ type: 'pinned', moment: null, error: why instanceof Error ? why.message : String(why) });
      }
      break;
    case 'release':
      try { changes?.release(m.kept); } catch { /* it is freed at the next start */ }
      break;
  }
};
