// Benchmark page: runs one QEMU build and posts its console to the server.
const { build, args, useStdio } = await (await fetch('/config')).json();
const t0 = performance.now();
let pending = '';
let chain = Promise.resolve();
function flush(done) {
  if (!pending && done === undefined) return;
  const body = JSON.stringify({ t: performance.now() - t0, data: pending, done });
  pending = '';
  chain = chain.then(() => fetch('/log', { method: 'POST', body }));
}
setInterval(flush, 50, undefined);
addEventListener('error', (e) => flush(`error: ${e.message}`));
addEventListener('unhandledrejection', (e) => flush(`rejection: ${e.reason?.stack ?? e.reason}`));

const js = `/build/${build.replace(/^build\//, '')}/qemu-system-arm.js`;
const files = await Promise.all(['zImage', 'board.dtb', 'initrd.gz'].map(async (name) =>
  [name, new Uint8Array(await (await fetch(`/.scratch/bench/${name}`)).arrayBuffer())]));
const { default: createQemu } = await import(js);
const put = (_tty, c) => { pending += String.fromCharCode(c); };
const module = await createQemu({
  arguments: args,
  mainScriptUrlOrBlob: js,
  locateFile: (f) => `${js.slice(0, js.lastIndexOf('/') + 1)}${f}`,
  onAbort: (what) => flush(`abort: ${what}`),
  onExit: (code) => flush(`exit: ${code}`),
  preRun: [(m) => {
    for (const [name, data] of files) m.FS.writeFile(`/${name}`, data);
    m.TTY.default_tty_ops.put_char = put;
    m.TTY.default_tty1_ops.put_char = put;
  }],
});

if (!useStdio) {
  // Only what the benchmark needs; web/src/vm/bridge.ts is the real client.
  const heap = module.wasmMemory.buffer;
  const b = new Uint32Array(heap, module._wasm_bridge(), 16);
  let tail = 0;
  setInterval(() => {
    const head = Atomics.load(b, 9);
    const out = new Uint8Array(heap, b[10], b[11]);
    for (; tail !== head; tail = (tail + 1) >>> 0) {
      pending += String.fromCharCode(out[tail % out.length]);
    }
  }, 20);
}
