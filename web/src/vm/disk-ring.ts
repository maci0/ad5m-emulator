// Consumer of struct WasmDiskRing (qemu include/system/wasm-bridge.h): answers
// the requests of the ad5m-chunk block driver.
// SPDX-License-Identifier: GPL-2.0-or-later

const MAGIC = 0x31534457; // "WDS1"
const HEADER_WORDS = 4;
const SLOT_WORDS = 6;
const Ring = { magic: 0, slots: 1, doorbell: 2 } as const;
const Slot = { state: 0, addr: 1, len: 2, erase: 3 } as const;
const SLOT_OFFSET_BYTES = 16;
const State = { requested: 1, done: 2, error: 3 } as const;

export type DiskRead = (offset: number, length: number) => Promise<Uint8Array>;
/** Settles once the data outlives the page. The machine stands still until then. */
export type DiskWrite = (offset: number, data: Uint8Array | Erased) => Promise<void>;
/** So many bytes read as zeros from now on. */
export interface Erased { erased: number }

type WaitAsync = (array: Int32Array, index: number, value: number) =>
  { async: false; value: string } | { async: true; value: Promise<string> };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Whether QEMU waits for an answer from the worker of this ring. */
export function diskAsked(memory: ArrayBufferLike, ringAddress: number): boolean {
  const words = new Int32Array(memory);
  const ring = ringAddress >>> 2;
  // The slot after those for reads is for writes.
  for (let n = 0; n <= (words[ring + Ring.slots] ?? 0); n++) {
    if (Atomics.load(words, ring + HEADER_WORDS + n * SLOT_WORDS + Slot.state) === State.requested) return true;
  }
  return false;
}

/**
 * Serve requests until `signal` aborts, then settle once no read is under way.
 * The slot after those for reads is for writes, one at a time.
 * Failed requests are answered as errors. Runs in a worker of its own: without
 * Atomics.waitAsync it blocks while nothing is being fetched.
 */
export async function serveDisk(
  memory: ArrayBufferLike, ringAddress: number, read: DiskRead,
  onError: (e: Error) => void, signal?: AbortSignal, write?: DiskWrite,
): Promise<void> {
  const heap = new Uint8Array(memory);
  const words = new Int32Array(memory);
  const view = new DataView(memory);
  const ring = ringAddress >>> 2;
  if (words[ring + Ring.magic] !== MAGIC) throw new Error('No disk ring at this address');
  const slots = words[ring + Ring.slots] ?? 0;
  const busy = new Map<number, Promise<void>>();
  // Firefox before 145 lacks it.
  const { waitAsync } = Atomics as unknown as { waitAsync?: WaitAsync };
  signal?.addEventListener('abort', () => { Atomics.notify(words, ring + Ring.doorbell); });

  const serve = async (n: number): Promise<void> => {
    const at = ring + HEADER_WORDS + n * SLOT_WORDS;
    const addr = (words[at + Slot.addr] ?? 0) >>> 0;
    const len = (words[at + Slot.len] ?? 0) >>> 0;
    const offset = Number(view.getBigUint64(at * 4 + SLOT_OFFSET_BYTES, true));
    let state: number = State.error;
    try {
      if (n === slots) {
        if (!write) throw new Error('This disk takes no writes');
        await write(offset, words[at + Slot.erase] ? { erased: len } : heap.slice(addr, addr + len));
      } else {
        const data = await read(offset, len);
        if (data.length !== len) throw new Error(`disk read at ${offset}: got ${data.length} of ${len} bytes`);
        heap.set(data, addr);
      }
      state = State.done;
    } catch (e) {
      onError(e instanceof Error ? e : new Error(String(e)));
    }
    // Before the store: QEMU can reuse the slot right after it.
    busy.delete(n);
    Atomics.store(words, at + Slot.state, state);
    Atomics.notify(words, at + Slot.state);
  };

  while (!signal?.aborted) {
    const bell = Atomics.load(words, ring + Ring.doorbell);
    for (let n = 0; n <= slots; n++) {
      const at = ring + HEADER_WORDS + n * SLOT_WORDS;
      if (!busy.has(n) && Atomics.load(words, at + Slot.state) === State.requested) {
        busy.set(n, serve(n));
      }
    }
    if (waitAsync) {
      // No timeout: WebKit 27.2 forgets the waiter when one ends. None is
      // needed, QEMU changes the doorbell after the request and before the wake.
      const w = waitAsync(words, ring + Ring.doorbell, bell);
      if (w.async) await w.value;
    } else if (busy.size > 0) {
      await sleep(1);
    } else {
      Atomics.wait(words, ring + Ring.doorbell, bell, 200);
      await sleep(0);
    }
  }
  await Promise.all(busy.values());
}
