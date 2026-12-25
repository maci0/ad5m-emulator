// Page of kinds.ts: runs one plan in one build. A worker notes when each byte
// of the guest's console comes, because a page is called too seldom for that.
// SPDX-License-Identifier: GPL-2.0-or-later
const { build, args } = await (await fetch('/config')).json();
const send = (body) => fetch('/result', { method: 'POST', body: JSON.stringify(body) });
addEventListener('error', (e) => void send({ error: e.message }));
addEventListener('unhandledrejection', (e) => void send({ error: String(e.reason?.stack ?? e.reason) }));

const js = `/${build}/qemu-system-arm.js`;
const elf = new Uint8Array(await (await fetch('/kinds.elf')).arrayBuffer());
const { default: createQemu } = await import(js);
const module = await createQemu({
  arguments: args,
  mainScriptUrlOrBlob: js,
  locateFile: (f) => `/${build}/${f}`,
  onAbort: (what) => void send({ error: `abort: ${what}` }),
  onExit: (code) => void send({ error: `exit: ${code}` }),
  preRun: [(m) => m.FS.writeFile('/kinds.elf', elf)],
});
/** Words 9 to 11 of struct WasmBridge: head, address and size of the console ring, see web/src/vm/bridge.ts. */
const watch = `onmessage = ({ data: { heap, at } }) => {
  const b = new Int32Array(heap, at, 16);
  const ring = new Uint8Array(heap, b[10] >>> 0, b[11] >>> 0);
  const marks = [];
  for (let tail = 0; ;) {
    // Nothing wakes this thread, so it looks again 20 times in a millisecond.
    Atomics.wait(b, 9, tail | 0, 0.05);
    const t = performance.now();
    for (const head = Atomics.load(b, 9) >>> 0; tail !== head; tail = (tail + 1) >>> 0) {
      const c = String.fromCharCode(ring[tail % ring.length]);
      marks.push([c, t]);
      if (c === 'Z' || c === '!') { postMessage(marks); return; }
    }
  }
};`;
const worker = new Worker(URL.createObjectURL(new Blob([watch], { type: 'text/javascript' })));
worker.onmessage = ({ data }) => void send({ marks: data });
worker.postMessage({ heap: module.wasmMemory.buffer, at: Number(module._wasm_bridge()) });
