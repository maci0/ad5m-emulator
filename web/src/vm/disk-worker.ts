// Dedicated worker that feeds the ad5m-chunk block driver.
// SPDX-License-Identifier: GPL-2.0-or-later

import { BridgeWord } from './bridge';
import { type DiskRead, serveDisk } from './disk-ring';
import { type DiskSource, openDisk } from './disk-source';

export interface DiskWorkerStart {
  memory: ArrayBufferLike;
  bridge: number;
  slot: 'emmc' | 'usb';
  source: DiskSource;
}
/** Sent to end the service. Answered with `stopped` after the last read. */
export const DISK_STOP = 'stop';
export type DiskWorkerMessage =
  | { type: 'read'; bytes: number }
  /** One read failed; the guest sees an I/O error. */
  | { type: 'error'; message: string }
  /** The source cannot be opened. Nothing will be answered. */
  | { type: 'failed'; message: string }
  | { type: 'stopped' };

const post = (m: DiskWorkerMessage) => { self.postMessage(m); };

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

async function serve({ memory, bridge, slot, source }: DiskWorkerStart): Promise<void> {
  try {
    const disk = await openDisk(source);
    const words = new Int32Array(memory, bridge);
    const word = slot === 'usb' ? BridgeWord.usbAddr : BridgeWord.diskAddr;
    // QEMU sets it when it opens the drive.
    while (Atomics.load(words, word) === 0) {
      if (stop.signal.aborted) return;
      await new Promise((r) => setTimeout(r, 2));
    }
    await serveDisk(memory, Atomics.load(words, word) >>> 0, (offset, length) =>
      readPadded(disk, offset, length), (e) => post({ type: 'error', message: e.message }), stop.signal);
  } catch (e) {
    post({ type: 'failed', message: e instanceof Error ? e.message : String(e) });
  }
}

self.onmessage = async (ev: MessageEvent<DiskWorkerStart | typeof DISK_STOP>) => {
  if (ev.data !== DISK_STOP) {
    served = serve(ev.data);
    return;
  }
  stop.abort();
  await served;
  post({ type: 'stopped' });
};
