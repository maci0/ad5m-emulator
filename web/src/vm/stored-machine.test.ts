// Starts on a kept disk in a store in memory: what they leave of its note.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { storedDisks } from './disk-store';
import { storedMachine } from './stored-machine';

/** As much of the origin private file system as disk-store.ts and state-store.ts use. */
class Dir {
  readonly entries = new Map<string, Dir | { bytes: Uint8Array<ArrayBuffer> }>();
  async getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<Dir> {
    const found = this.entries.get(name) ?? (o?.create ? new Dir() : null);
    if (!(found instanceof Dir)) throw new DOMException(name, 'NotFoundError');
    this.entries.set(name, found);
    return found;
  }
  async getFileHandle(name: string, o?: { create?: boolean }) {
    const file = this.entries.get(name) ?? (o?.create ? { bytes: new Uint8Array() } : null);
    if (!file || file instanceof Dir) throw new DOMException(name, 'NotFoundError');
    this.entries.set(name, file);
    return {
      getFile: async () => new File([file.bytes], name),
      createWritable: async () => Object.assign(new WritableStream<Uint8Array<ArrayBuffer>>({ write: (more) => { file.bytes = Buffer.concat([file.bytes, more]); } }), {
        write: async (text: string) => { writes.push(name); file.bytes = new TextEncoder().encode(text); }, close: async () => {},
      }),
    };
  }
  async removeEntry(name: string) { this.entries.delete(name); }
  async *keys() { yield* this.entries.keys(); }
}

const root = new Dir();
/** Names of the files that were written, and how often a disk was opened. */
const writes: string[] = [];
let opened = 0;

const part = new Uint8Array(1);
class DiskWorker extends EventTarget {
  postMessage() {
    opened++;
    const files = { kernel: part, dtb: part, logo: part, controllers: null, forgeX: '1.4.2', software: '5.2.0', startedOnce: true, boot0: true };
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { type: 'boot', files } })));
  }
  terminate() {}
}

const own = { navigator: globalThis.navigator, Worker: globalThis.Worker, fetch: globalThis.fetch, location: globalThis.location };
const set = (all: Record<string, unknown>) => { for (const [k, value] of Object.entries(all)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true }); };
beforeAll(() => set({
  navigator: {
    storage: { getDirectory: async () => root },
    locks: { request: async (...a: unknown[]) => await (a.at(-1) as (lock: object) => unknown)({}) },
  },
  Worker: DiskWorker,
  fetch: async () => new Response(part),
  location: new URL('http://x.example/'),
}));
afterAll(() => set(own));

/** A printer with this note, and a start of it by a page whose emulator has HS200. Returns the mode, or why there was no start. */
async function start(id: string, note: string, restore = false): Promise<{ mode: string | undefined; before: string; after: string }> {
  const dir = await (await root.getDirectoryHandle('ad5m-disks', { create: true })).getDirectoryHandle(id, { create: true });
  for (const [name, text] of [['data', 'x'], ['index', 'x'], ['note.json', note]] as const) await (await (await dir.getFileHandle(name, { create: true })).createWritable()).write(text);
  const read = async () => Buffer.from(await (await (await dir.getFileHandle('note.json')).getFile()).arrayBuffer()).toString('hex');
  const before = await read();
  writes.length = opened = 0;
  const mode = await storedMachine({ moduleUrl: 'http://x.example/qemu-system-arm.js', disk: { kind: 'blob', blob: new Blob() }, id, version: '5.2.0', restore, emmc: 'hs200' })
    .then((m) => { m.free(); return m.options.args[1]; }, (e: Error) => e.message);
  return { mode, before, after: await read() };
}

const NOTE = { version: '5.2.0', recipe: null, forgeX: '1.4.2', software: '5.2.0' };

test.each([['missing', {}, 'ad5m'], ['hs200', { emmc: 'hs200' }, 'ad5m,emmc=hs200']] as const)('a kept printer whose mode of the eMMC is %s starts with it, and its note keeps it', async (name, more, mode) => {
  const seen = await start(name, JSON.stringify({ ...NOTE, ...more }));
  expect(seen.mode).toBe(mode);
  expect(seen.after).toBe(seen.before);
  expect([writes, opened]).toEqual([['note.json'], 1]);
});

const UNKNOWN = ['hs400', '', 'HS200', 1, null, true, ['hs200'], { mode: 'hs200' }].map((v) => [v] as const);
test.each(UNKNOWN)('a kept printer with the mode %j does not start, and its note stays as it is', async (emmc) => {
  // Fields and white space that this page would not write.
  const seen = await start(`unknown ${JSON.stringify(emmc)}`, JSON.stringify({ ...NOTE, emmc, later: 1 }, null, 1));
  expect(seen.mode).toContain('made with a newer version of this page');
  expect(seen.after).toBe(seen.before);
  expect([writes, opened]).toEqual([[], 0]);
  expect((await storedDisks()).find((d) => d.id === `unknown ${JSON.stringify(emmc)}`)).toMatchObject({ version: '5.2.0', forgeX: '1.4.2', newer: true });
});

test('its saved state with such a mode does not go on or start the printer either, and stays as it is', async () => {
  const id = 'saved';
  const states = await root.getDirectoryHandle('ad5m-vm', { create: true });
  const text = JSON.stringify({ startTime: 7000, disk: { id, moment: { at: 0, sum: 0 } }, history: [], direct: false, emmc: 'hs400' }, null, 1);
  const file = await states.getFileHandle('key-1.ok', { create: true });
  await (await file.createWritable()).write(text);
  const seen = await start(id, JSON.stringify({ ...NOTE, emmc: 'hs400' }), true);
  expect(seen.mode).toContain('made with a newer version of this page');
  expect(seen.after).toBe(seen.before);
  expect([writes, opened]).toEqual([[], 0]);
  expect(await (await file.getFile()).text()).toBe(text);
});

test('a machine saved by a replaced emulator goes on in the one that is told of it, and only its next save changes it', async () => {
  root.entries.delete('ad5m-vm');
  const [OLD, NEW] = ['http://x.example/old/qemu-system-arm.js', 'http://x.example/new/qemu-system-arm.js'];
  set({ fetch: async (url: string) => new Response(String(url).includes('/old/') ? 'old' : 'new') });
  try {
    const id = 'replaced';
    const open = async (moduleUrl: string, savedBy?: string) => {
      const m = await storedMachine({ moduleUrl, savedBy, disk: { kind: 'blob', blob: new Blob() }, id, version: '5.2.0', restore: true, emmc: 'hs200' });
      m.free();
      return m;
    };
    const about = { version: '5.2.0', at: 1, own: 1, build: 'b', recipe: null };
    const states = await root.getDirectoryHandle('ad5m-vm', { create: true });
    const disk = await (await root.getDirectoryHandle('ad5m-disks', { create: true })).getDirectoryHandle(id, { create: true });
    for (const name of ['data', 'index']) await (await (await disk.getFileHandle(name, { create: true })).createWritable()).write('x');
    await (await (await disk.getFileHandle('note.json', { create: true })).createWritable()).write(JSON.stringify({ ...NOTE, emmc: 'hs200' }));
    const save = async (m: Awaited<ReturnType<typeof open>>) => await m.keep({ data: new Uint8Array(3), moment: { at: 0, sum: 0 } }, about, [], null, () => {});
    await save(await open(OLD));
    const kept = [...states.entries.keys()].sort();
    // Not by itself: the other emulator has to be named.
    expect((await open(NEW)).restored).toBe(false);
    const on = await open(NEW, OLD);
    expect([on.restored, on.emmc, on.direct, on.options.moduleUrl]).toEqual([true, 'hs200', false, NEW]);
    expect([...states.entries.keys()].sort()).toEqual(kept);
    expect((await open(OLD)).restored).toBe(true);
    await save(on);
    expect([(await open(OLD)).restored, (await open(NEW)).restored]).toEqual([false, true]);
  } finally {
    set({ fetch: async () => new Response(part) });
  }
});
