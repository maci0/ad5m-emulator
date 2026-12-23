// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { AD5M_CMD_RECORD_SIZE, AD5M_CMD_RING_LEN, Ad5mTwinStateLayout as State } from '../twin/layout.gen';
import { CommandRing, commandInput, consoleInputs } from '../twin/command-ring';
import { BridgeFeature, BridgeWord as W, TimeRatio, VmBridge } from './bridge';
import { serveDisk } from './disk-ring';
import type { DiskWorkerMessage } from './disk-worker';
import { ask, missingFeature, threadError } from './machine';

const BRIDGE = 1024;
const POLL = 2048;
const IN = 4096;
const OUT = 8192;

function bridge(features?: number) {
  const memory = new SharedArrayBuffer(65536);
  const w = new Uint32Array(memory, BRIDGE, 54);
  w[W.magic] = 0x31524257;
  w[W.pollSeq] = POLL;
  w[W.inAddr] = IN; w[W.inSize] = 16;
  w[W.outAddr] = OUT; w[W.outSize] = 16;
  return { memory, w, b: new VmBridge(memory, BRIDGE, features), heap: new Uint8Array(memory) };
}

test('console output wraps and counts overtaken bytes', () => {
  const { w, b, heap } = bridge();
  const emit = (text: string) => {
    for (const c of text) {
      const head = w[W.outHead]!;
      heap[OUT + (head % 16)] = c.charCodeAt(0);
      w[W.outHead] = head + 1;
    }
  };
  const read = () => new TextDecoder().decode(b.readConsole() ?? new Uint8Array());
  emit('0123456789');
  expect(read()).toBe('0123456789');
  emit('abcdefghij');
  expect(read()).toBe('abcdefghij');
  expect(b.readConsole()).toBeNull();
  emit('ABCDEFGHIJKLMNOPQRST');
  expect(read()).toBe('EFGHIJKLMNOPQRST');
  expect(b.consoleDropped).toBe(4);
});

test('console counters survive the 32-bit wrap', () => {
  const { w, b, heap } = bridge();
  w[W.inHead] = 0xfffffffe;
  w[W.inTail] = 0xfffffffe;
  expect(b.writeConsole(new TextEncoder().encode('wxyz'))).toBe(4);
  expect(w[W.inHead]).toBe(2);
  expect(String.fromCharCode(heap[IN + 14]!, heap[IN + 15]!, heap[IN]!, heap[IN + 1]!)).toBe('wxyz');
});

test('console input stops at a full ring and wakes QEMU', () => {
  const { memory, b } = bridge();
  expect(b.writeConsole(new Uint8Array(20))).toBe(16);
  expect(b.writeConsole(new Uint8Array(1))).toBe(0);
  expect(new Uint32Array(memory, POLL, 1)[0]).toBe(2);
});

test('the outcome of an earlier save does not count for the next one', () => {
  const { w, b } = bridge();
  const [RUNNING, DONE] = [1, 2];
  b.save();
  // QEMU first waits for the disk, for as long as a part of it is on its way.
  expect(b.saveProgress).toBe('running');
  w[W.save] = RUNNING;
  w[W.save] = DONE;
  expect(b.saveProgress).toBe('done');
  b.save();
  expect(b.saveProgress).toBe('running');
});

test('a picture is handed over once it is wanted', () => {
  const { w, b, heap } = bridge();
  w[W.cameraAddr] = 12288;
  expect(b.pictureWanted).toBe(false);
  w[W.camera] = 1;
  expect(b.pictureWanted).toBe(true);
  b.putPicture(new Uint8Array([255, 216, 7]));
  expect(b.pictureWanted).toBe(false);
  expect([w[W.camera], w[W.cameraLen], heap[12290]]).toEqual([2, 3, 7]);
  expect(() => b.putPicture(new Uint8Array(614401))).toThrow('too large');
});

test('writes to the stick are asked for only where QEMU can hand them over', () => {
  const now = bridge(BridgeFeature.usbStores);
  now.b.setUsbStores(true);
  expect(now.w[W.usbStores]).toBe(1);
  now.b.setUsbStores(false);
  expect(now.w[W.usbStores]).toBe(0);
  // Earlier builds have other memory behind their shorter structure.
  const before = bridge();
  before.w[W.usbStores] = 0x1234;
  before.b.setUsbStores(false);
  expect(() => before.b.setUsbStores(true)).toThrow('keeps the writes');
  expect(before.w[W.usbStores]).toBe(0x1234);
});

test('time ratio covers the last second', () => {
  const r = new TimeRatio();
  for (let t = 0; t <= 2000; t += 100) r.update(BigInt(t) * 500_000n, t);
  let last = 0;
  for (let t = 2100; t <= 4000; t += 100) last = r.update(1_000_000_000n + BigInt(t - 2000) * 1_000_000n, t);
  expect(last).toBeCloseTo(1, 5);
});

test('command ring refuses a 257th record', () => {
  const memory = new SharedArrayBuffer(32768);
  const c = new CommandRing(memory, 4096, 0, 8192);
  c.push(commandInput({ op: 'touch', x: 10, y: 20, down: true }));
  expect([...new Uint32Array(memory, 4096 + 8192, 4)]).toEqual([1, 10, 20, 1]);
  c.push(commandInput({ op: 'bedTilt', xMm: 0.5, yMm: -0.25 }));
  const at = 4096 + 8192 + AD5M_CMD_RECORD_SIZE + 16;
  expect([...new Float32Array(memory, at, 2)]).toEqual([0.5, -0.25]);
  const later = { ...commandInput({ op: 'ambient', celsius: 20 }), at: 7n };
  for (let i = 2; i < AD5M_CMD_RING_LEN; i++) c.push(later);
  expect(c.waitingFrom).toBeNull();
  c.push({ ...later, at: 9n });
  expect(c.waitingFrom).toBe(9n);
  // The machine takes the first one at 5 ms and writes the time into it.
  new BigUint64Array(memory, 4096 + 8192 + 24, 1)[0] = 5_000_000n;
  Atomics.store(new Int32Array(memory, 4096 + State.cmd_tail, 1), 0, 1);
  c.pump();
  expect(c.waitingFrom).toBeNull();
  expect(c.taken).toEqual([{ at: 5_000_000n, op: 1, words: [10, 20, 1, 0, 0] }]);
  expect(c.idle).toBe(false);
});

test('console input travels in records of 16 bytes', () => {
  const [first, second] = consoleInputs(new Uint8Array(17).fill(65));
  expect(first).toEqual({ at: 0n, op: 32, words: [16, 0x41414141, 0x41414141, 0x41414141, 0x41414141] });
  expect(second).toEqual({ at: 0n, op: 32, words: [1, 0x41, 0, 0, 0] });
});

test('disk ring answers requests and reports failures', async () => {
  const memory = new SharedArrayBuffer(65536);
  const words = new Int32Array(memory);
  const view = new DataView(memory);
  const ring = 1024;
  words[256] = 0x31534457;
  words[257] = 16;
  const request = (n: number, addr: number, len: number, offset: bigint) => {
    const at = ring + 16 + n * 24;
    view.setUint32(at + 4, addr, true);
    view.setUint32(at + 8, len, true);
    view.setBigUint64(at + 16, offset, true);
    Atomics.store(words, at / 4, 1);
    Atomics.add(words, 258, 1);
    Atomics.notify(words, 258);
  };
  const settled = async (n: number) => {
    const i = (ring + 16 + n * 24) / 4;
    for (let t = 0; t < 400 && Atomics.load(words, i) === 1; t++) await Bun.sleep(5);
    return Atomics.load(words, i);
  };
  const stop = new AbortController();
  let release: (() => void) | undefined;
  const errors: string[] = [];
  const served = serveDisk(memory, ring, async (offset, length) => {
    if (offset === 0) throw new Error('unreachable');
    if (offset === 9 * 2 ** 32) await new Promise<void>((r) => { release = r; });
    return new Uint8Array(length).fill(offset / 2 ** 32);
  }, (e) => errors.push(e.message), stop.signal);
  request(3, 32768, 512, 7n << 32n);
  request(4, 40000, 512, 0n);
  expect(await settled(3)).toBe(2);
  expect(await settled(4)).toBe(3);
  expect(errors).toEqual(['unreachable']);
  const heap = new Uint8Array(memory);
  expect([heap[32767], heap[32768], heap[33279], heap[33280]]).toEqual([0, 7, 7, 0]);
  // It settles only after the reads under way have ended.
  request(6, 32768, 512, 9n << 32n);
  while (!release) await Bun.sleep(1);
  let ended = false;
  void served.then(() => { ended = true; });
  stop.abort();
  await Bun.sleep(20);
  expect(ended).toBe(false);
  release();
  await served;
});

test('a disk request after a long idle time is served where an expired wait is forgotten', async () => {
  type WaitAsync = (a: Int32Array, i: number, v: number, timeout?: number) => { async: boolean; value: unknown };
  const atomics = Atomics as unknown as { waitAsync: WaitAsync };
  const real = atomics.waitAsync;
  // WebKit 27.2: when the timeout ends, the promise never settles. Here it ends at once.
  atomics.waitAsync = (a, i, v, timeout) =>
    timeout === undefined ? real(a, i, v) : { async: true, value: new Promise(() => {}) };
  const memory = new SharedArrayBuffer(65536);
  const words = new Int32Array(memory);
  words[256] = 0x31534457;
  words[257] = 1;
  const stop = new AbortController();
  try {
    const served = serveDisk(memory, 1024, async (_, length) => new Uint8Array(length).fill(5), () => {}, stop.signal);
    await Bun.sleep(20);
    words[261] = 32768;
    words[262] = 512;
    Atomics.store(words, 260, 1);
    Atomics.add(words, 258, 1);
    Atomics.notify(words, 258);
    for (let t = 0; t < 4000 && Atomics.load(words, 260) === 1; t++) await Bun.sleep(5);
    expect(Atomics.load(words, 260)).toBe(2);
    stop.abort();
    await served;
  } finally {
    atomics.waitAsync = real;
  }
});

test('the feature test names what the browser lacks', () => {
  const g = globalThis as { crossOriginIsolated?: boolean };
  const isolated = g.crossOriginIsolated;
  const validate = WebAssembly.validate;
  const without = (opcode: number): typeof validate => (b) => !(b as Uint8Array).includes(opcode);
  try {
    g.crossOriginIsolated = false;
    expect(missingFeature()).toContain('isolation');
    g.crossOriginIsolated = true;
    WebAssembly.validate = without(18); // return_call
    expect(missingFeature()).toBe('WebAssembly tail calls');
    WebAssembly.validate = without(25); // catch_all
    expect(missingFeature()).toBe('WebAssembly exceptions');
    WebAssembly.validate = () => true;
    expect(missingFeature()).toBeNull();
  } finally {
    WebAssembly.validate = validate;
    if (isolated === undefined) delete g.crossOriginIsolated;
    else g.crossOriginIsolated = isolated;
  }
});

test('the end of a thread is told without the address of the script', () => {
  const said = 'worker sent an error! http://127.0.0.1:8080/vm/qemu-system-arm.js:1: Uncaught RangeError: WebAssembly.Table.grow(): failed to grow table by 512';
  expect(threadError(said)).toBe('one of its threads failed (RangeError: WebAssembly.Table.grow(): failed to grow table by 512)');
  expect(threadError('worker sent an error! undefined:undefined: undefined')).toBe('one of its threads failed');
  expect(threadError('qemu-system-arm: warning')).toBeNull();
});

test('a download in trouble is not taken for a disk that does not answer', async () => {
  const worker = Object.assign(new EventTarget(), { postMessage() {} });
  const say = (data: DiskWorkerMessage) => { worker.dispatchEvent(new MessageEvent('message', { data })); };
  const boot = () => ask(worker as unknown as Worker, { type: 'boot' }, 'boot', 20);
  const trouble = { text: 'no data came for 15 seconds. Trying again.', state: 'again' } as const;

  const answered = boot();
  say({ type: 'trouble', trouble });
  await Bun.sleep(60);
  say({ type: 'trouble', trouble: { ...trouble, state: 'stopped' } });
  await Bun.sleep(60);
  say({ type: 'trouble', trouble: null });
  say({ type: 'boot', files: null, error: 'none' });
  expect((await answered).error).toBe('none');

  const silent = boot();
  say({ type: 'trouble', trouble });
  say({ type: 'trouble', trouble: null });
  await expect(silent).rejects.toThrow('The disk did not answer');
});
