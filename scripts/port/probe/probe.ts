// Which ways lead from Bun on Windows to QEMU: the twin file, a unix socket, a
// named pipe, and the end of the child with its parent. host.c stands in for QEMU.
// Usage: probe.exe HOST.EXE    prints a line per way and ends with 0 if it could try all.
// SPDX-License-Identifier: GPL-2.0-or-later

import { dlopen, FFIType, ptr, toArrayBuffer, type Pointer } from 'bun:ffi';
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const host = process.argv.at(-1)!;
const SIZE = 8 * 1024 * 1024;

if (process.env.PROBE_CHILD) {
  // The parent that will be killed: starts the host, says its number, waits.
  const [twin, sock, pipe] = process.env.PROBE_CHILD.split('|') as [string, string, string];
  const p = Bun.spawn([host, twin, sock, pipe], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  console.log(`pid ${p.pid}`);
  await Bun.sleep(25_000);
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'ad5m-probe-'));
const [twin, sock] = [join(dir, 'twin.bin'), join(dir, 'qmp')];
const pipe = `\\\\.\\pipe\\ad5m-probe-${process.pid}`;
const say = (name: string, result: string) => console.log(`${name}: ${result}`);
const attempt = async (name: string, f: () => string | Promise<string>) => {
  try {
    say(name, `ok, ${await f()}`);
  } catch (e) {
    say(name, `FAILS, ${e instanceof Error ? e.message : String(e)}`);
  }
};

const child = Bun.spawn([host, twin, sock, pipe], { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' });
await Bun.sleep(1500);

/** The count moves, and a word that we write comes back in the next one. */
const watch = async (get: (i: number) => number, set: (i: number, v: number) => void): Promise<string> => {
  const first = get(0);
  set(2, 0x1234567);
  await Bun.sleep(300);
  if (get(1) !== 0x41443554) throw new Error('not the content of the host');
  if (get(0) === first) throw new Error('the count stands still');
  if (get(3) !== 0x1234567) throw new Error('the host does not see our write');
  return `count ${first} to ${get(0)}, our write came back`;
};

await attempt('file, read and write', () => {
  const fd = openSync(twin, 'r+');
  const word = Buffer.alloc(4);
  return watch((i) => (readSync(fd, word, 0, 4, i * 4), word.readUInt32LE()), (i, v) => {
    word.writeUInt32LE(v);
    writeSync(fd, word, 0, 4, i * 4);
  }).finally(() => closeSync(fd));
});
await attempt('file, 8 MB read 50 times', () => {
  const fd = openSync(twin, 'r');
  const all = Buffer.alloc(SIZE);
  const from = performance.now();
  for (let i = 0; i < 50; i++) readSync(fd, all, 0, SIZE, 0);
  const ms = (performance.now() - from) / 50;
  closeSync(fd);
  return `${ms.toFixed(2)} ms each`;
});
await attempt('file, block under a sequence number', () => {
  const fd = openSync(twin, 'r');
  const [seq, block] = [Buffer.alloc(4), Buffer.alloc(4000)];
  const at = () => (readSync(fd, seq, 0, 4, 4096), seq.readUInt32LE());
  let [whole, again, torn, back, last] = [0, 0, 0, 0, 0];
  for (const end = performance.now() + 3000; performance.now() < end;) {
    const before = at();
    readSync(fd, block, 0, 4000, 4100);
    if (before & 1 || at() !== before) { again++; continue; }
    whole++;
    if (before < last) back++;
    last = before;
    for (let i = 0; i < 1000; i++) if (block.readUInt32LE(i * 4) !== before / 2) { torn++; break; }
  }
  closeSync(fd);
  if (!whole || torn || back) throw new Error(`${whole} whole, of them ${torn} torn, ${back} older than the one before`);
  return `${whole} whole, ${again} read again, none torn`;
});
await attempt('file, 20000 commands through the ring', async () => {
  const fd = openSync(twin, 'r+');
  const word = Buffer.alloc(4);
  const get = (i: number) => (readSync(fd, word, 0, 4, i * 4), word.readUInt32LE());
  const set = (i: number, v: number) => (word.writeUInt32LE(v), writeSync(fd, word, 0, 4, i * 4));
  const end = performance.now() + 10_000;
  for (let head = 0; head < 20_000;) {
    while (head - get(4097) >= 256) if (performance.now() > end) throw new Error(`stops at ${head}`); else await Bun.sleep(1);
    set(8192 + (head % 256), head + 1);
    set(4096, ++head);
  }
  while (get(4097) !== 20_000) if (performance.now() > end) throw new Error('the last ones did not arrive'); else await Bun.sleep(1);
  const bad = get(4098);
  closeSync(fd);
  if (bad) throw new Error(`${bad} commands arrived wrong`);
  return 'all right';
});
await attempt('Bun.mmap', () => {
  const m = Bun.mmap(twin, { shared: true });
  const w = new Uint32Array(m.buffer, m.byteOffset, 4);
  return watch((i) => w[i]!, (i, v) => void (w[i] = v));
});
await attempt('bun:ffi MapViewOfFile', () => {
  const k = dlopen('kernel32.dll', {
    CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.ptr },
    CreateFileMappingW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.ptr },
    MapViewOfFile: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.u64], returns: FFIType.ptr },
  }).symbols;
  const name = Buffer.from(`${resolve(twin)}\0`, 'utf16le');
  const f = k.CreateFileW(ptr(name), 0xc0000000, 7, null, 3, 0, null);
  const m = k.CreateFileMappingW(f, null, 4, 0, SIZE, null);
  const view = k.MapViewOfFile(m, 6, 0, 0, SIZE);
  if (!view) throw new Error('no view');
  const w = new Uint32Array(toArrayBuffer(view as Pointer, 0, SIZE));
  return watch((i) => w[i]!, (i, v) => void (w[i] = v));
});

const echo = (path: string, text: string): Promise<string> => new Promise((done, fail) => {
  const s = connect(path);
  const timer = setTimeout(() => (s.destroy(), fail(new Error('no answer in 3 s'))), 3000);
  s.on('connect', () => s.write(text));
  s.on('error', (e) => (clearTimeout(timer), fail(e)));
  s.on('data', (d) => (clearTimeout(timer), s.end(), done(`answer ${JSON.stringify(d.toString())}`)));
});
await attempt('unix socket, node:net', () => echo(sock, 'hello\n'));
await attempt('named pipe, node:net', () => echo(pipe, 'hello\n'));
await attempt('named pipe, a second time', async () => (await Bun.sleep(300), echo(pipe, 'quit\n')));
await attempt('host ended by itself', async () => {
  const code = await Promise.race([child.exited, Bun.sleep(3000).then(() => 'still runs')]);
  if (code !== 7) throw new Error(String(code));
  return 'code 7';
});
child.kill();
await child.exited;

await attempt('host ends with a killed parent', async () => {
  const self = process.argv[0]!.endsWith('bun.exe') ? [process.argv[0]!, import.meta.path] : [process.execPath];
  const p = Bun.spawn([...self, host], { env: { ...process.env, PROBE_CHILD: `${join(dir, 't2')}|${join(dir, 'q2')}|${pipe}-2` }, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });
  const { value } = await p.stdout.getReader().read();
  const pid = Number(/pid (\d+)/.exec(new TextDecoder().decode(value))?.[1]);
  if (!pid) throw new Error('no child');
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  if (!alive()) throw new Error('the host did not run');
  p.kill('SIGKILL');
  await p.exited;
  await Bun.sleep(1000);
  if (alive()) { process.kill(pid); throw new Error('it outlives the parent'); }
  return 'gone within 1 s';
});
try { rmSync(dir, { recursive: true, force: true }); say('directory', 'deleted'); } catch (e) { say('directory', `stays: ${String(e)}`); }
process.exit(0);
