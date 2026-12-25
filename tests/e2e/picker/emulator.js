// Stands in for qemu-system-arm.js. As with the fault of the real one, it begins
// and then waits for ever: its factory never settles. Before that it reads the
// first byte of its disk, says it, and writes the next number there.
// The addresses are of its own choice, the layouts those of WasmBridge and
// WasmDiskRing (web/src/vm/bridge.ts, disk-ring.ts).
// SPDX-License-Identifier: GPL-2.0-or-later
const BRIDGE = 1024;
const RING = 4096;
const DATA = 8192;
const SECTOR = 512;
const DISK_ADDR = BRIDGE / 4 + 13;
/** One slot for reads, then the one for writes: state, address, length, erase, offset. */
const [READ, WRITE] = [RING / 4 + 4, RING / 4 + 10];
const [REQUESTED, DONE] = [1, 2];

export default function create(init) {
  const wasmMemory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
  const words = new Int32Array(wasmMemory.buffer);
  const bytes = new Uint8Array(wasmMemory.buffer);
  words[BRIDGE / 4] = 0x31524257;
  words[BRIDGE / 4 + 1] = 2048;
  words[RING / 4] = 0x31534457;
  words[RING / 4 + 1] = 1;
  let stopped = false;
  const module = {
    wasmMemory,
    FS: { mkdirTree() {}, writeFile() {}, open() {}, read() {} },
    _wasm_bridge: () => BRIDGE,
    _wasm_bridge_stop: () => {
      if (!stopped) init.print('stopped');
      stopped = true;
    },
  };
  const ask = async (slot) => {
    words[slot + 1] = DATA;
    words[slot + 2] = SECTOR;
    Atomics.store(words, slot, REQUESTED);
    Atomics.add(words, RING / 4 + 2, 1);
    Atomics.notify(words, RING / 4 + 2);
    while (Atomics.load(words, slot) === REQUESTED) await new Promise((r) => queueMicrotask(() => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); }));
    if (words[slot] !== DONE) init.print('the disk failed');
    Atomics.store(words, slot, 0);
  };
  init.instantiateWasm({}, async () => {
    for (const f of init.preRun) f(module);
    Atomics.store(words, DISK_ADDR, RING);
    await ask(READ);
    init.print(`read ${bytes[DATA]}`);
    module.FS.read();
    bytes[DATA]++;
    await ask(WRITE);
    init.print('written');
  });
  return new Promise(() => {});
}
