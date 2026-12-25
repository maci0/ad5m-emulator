// What the page keeps in the browser: a full browser, a tab closed in the
// middle, several tabs at once.
// SPDX-License-Identifier: GPL-2.0-or-later

import { fileURLToPath } from 'node:url';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { PICKER } from '../run.ts';
import type { Stores } from './stores.ts';

declare const window: { stores: Stores; disk?: Worker; goOn(): Promise<string | null>; stick?: ReturnType<Stores['StickStore']['open']> };
const NOTE = (startTime: number) => ({ startTime, disk: null, history: [] });
const DISK = 'a'.repeat(64);

async function tab(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${PICKER.url}stores.html`);
  await page.waitForFunction(() => 'stores' in window);
  return page;
}

/** Stores a machine of so many bytes that do not compress; `null` or the error. */
const save = (page: Page, startTime: number, bytes = 1000) => page.evaluate(async ([note, size]) => {
  const state = new Uint8Array(size);
  for (let at = 0; at < size; at += 65536) crypto.getRandomValues(state.subarray(at, Math.min(size, at + 65536)));
  return window.stores.state.storeState('k', state, note).then(() => null, (e: Error) => e.message);
}, [NOTE(startTime), bytes] as const);

/** startTime of the machine that is kept, once its state has been read, or null. */
const kept = (page: Page) => page.evaluate(async () => (await window.stores.state.loadState('k'))?.note.startTime ?? null);

/** Under the lock of the store: its directory goes with the state that is deleted, and comes with the next look. */
const files = (page: Page) => page.evaluate(() => navigator.locks.request('ad5m-vm-store', async () => {
  const names: string[] = [];
  for await (const n of (await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-vm', { create: true })).keys()) names.push(n);
  return names.length;
}));

test('a new saved machine takes the place of the one before', async ({ context }) => {
  const page = await tab(context);
  expect(await kept(page)).toBeNull();
  for (const n of [1, 2]) {
    expect(await save(page, n)).toBeNull();
    expect(await kept(page)).toBe(n);
  }
  expect(await files(page)).toBe(2);
  await page.evaluate(() => window.stores.state.dropState());
  expect(await kept(page)).toBeNull();
});

test('one that an earlier version of the page stored goes on, and makes way for the next', async ({ context }) => {
  const page = await tab(context);
  await page.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-vm', { create: true });
    const write = async (name: string, data: Blob) => {
      const out = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await data.stream().pipeTo(out);
    };
    await write('k.part', await new Response(new Blob(['state']).stream().pipeThrough(new CompressionStream('gzip'))).blob());
    await write('k.ok', new Blob(['{"startTime":7,"disk":null,"history":[]}']));
  });
  expect(await kept(page)).toBe(7);
  expect(await save(page, 8)).toBeNull();
  expect(await kept(page)).toBe(8);
  expect(await files(page)).toBe(2);
});

test('a state whose end a power loss took is not loaded, and makes way for the next', async ({ context }) => {
  const page = await tab(context);
  expect(await save(page, 1, 100_000)).toBeNull();
  await page.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-vm');
    for await (const name of dir.keys()) if (name.endsWith('.part')) {
      const out = await (await dir.getFileHandle(name)).createWritable({ keepExistingData: true });
      await out.truncate(50_000);
      await out.close();
    }
  });
  expect(await kept(page)).toBeNull();
  expect(await save(page, 2)).toBeNull();
  expect(await kept(page)).toBe(2);
});

/** Begins a save that stands still after its first bytes. `window.goOn()` lets it end. */
const saveHalf = (page: Page, startTime: number) => page.evaluate((note) => {
  const Real = CompressionStream;
  const held = Promise.withResolvers<void>();
  const begun = Promise.withResolvers<void>();
  globalThis.CompressionStream = function (format: CompressionFormat) {
    const real = new Real(format);
    const hold = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      async transform(d, out) { begun.resolve(); await held.promise; out.enqueue(d); },
    });
    void hold.readable.pipeTo(real.writable);
    return { readable: real.readable, writable: hold.writable };
  } as unknown as typeof CompressionStream;
  const saved = window.stores.state.storeState('k', new Uint8Array(1000), note).then(() => null, (e: Error) => e.message);
  window.goOn = () => { held.resolve(); return saved; };
  return begun.promise;
}, NOTE(startTime));

test('a tab closed in the middle of a save leaves the machine saved before', async ({ context }) => {
  const page = await tab(context);
  expect(await save(page, 1)).toBeNull();
  await saveHalf(page, 2);
  await page.close();
  const next = await tab(context);
  expect(await kept(next)).toBe(1);
  expect(await save(next, 3)).toBeNull();
  expect(await kept(next)).toBe(3);
  expect(await files(next)).toBe(2);
});

test('two tabs that save at once both succeed, and the later one stays', async ({ context }) => {
  const [one, two] = [await tab(context), await tab(context)];
  await saveHalf(one, 1);
  const second = save(two, 2);
  // Its turn comes after the first; without that it fails by now.
  await Promise.race([second, two.waitForTimeout(500)]);
  expect(await one.evaluate(() => window.goOn())).toBeNull();
  expect(await second).toBeNull();
  expect(await kept(one)).toBe(2);
  expect(await files(two)).toBe(2);
});

test('a full browser keeps the machine saved before, and says why in plain words', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium lets a test set the quota.');
  const page = await tab(context);
  expect(await save(page, 1)).toBeNull();
  const session = await context.newCDPSession(page);
  const origin = new URL(PICKER.url).origin;
  await session.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 200_000 });
  expect(await save(page, 2, 3_000_000)).toMatch(/^This browser has no room for it\. The state that you saved before is still there\./);
  expect(await kept(page)).toBe(1);
  await session.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
  expect(await page.evaluate((id) => window.stores.disk.noteDisk(id, { version: '5.2.0', recipe: null, forgeX: null, software: null }).then(() => null, (e: Error) => e.message), DISK))
    .toContain('no space left for the printer\'s disk. Make room');
});

const WORDS = { version: '5.2.0', at: new Date(2026, 11, 23, 23, 6).getTime(), own: 90, build: 'b', recipe: null };
const KEY = 'ad5m-emulator-saved';
/** The view of the saved state on a page whose printer runs, or has not been started yet. */
const view = (page: Page, runs: boolean) => page.evaluate(([on, words]) => {
  const machine = {
    shown: on, earlier: false, progress: () => (on ? { done: true, stands: null, ended: null } : null), build: async () => 'b', disk: null, unopened: null,
    dropSaved: () => { document.body.dataset.dropped = '1'; },
    save: async (what: object) => {
      const about = { ...words, ...what, at: Date.now() };
      return { about, bytes: await window.stores.state.storeState('k', new Uint8Array(9), { startTime: 5, disk: null, history: [], about }) };
    },
  };
  const picker = { state: () => ({ phase: 'choose' }), subscribe: () => {}, stored: () => null };
  const v = new window.stores.SavedView(machine as unknown as ConstructorParameters<Stores['SavedView']>[0]);
  document.body.append(v.drop, v.offer, v.keep);
  v.attach(picker as unknown as Parameters<typeof v.attach>[0]);
}, [runs, WORDS] as const);
const offer = (page: Page) => page.locator('section.saved', { hasText: 'Continue where you stopped' });

test('a save that finds no room leaves nothing behind on the disk', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium lets a test set the quota.');
  const page = await tab(context);
  const store = (at: number, size: number) => page.evaluate(async ([id, moment, bytes]) => {
    const state = new Uint8Array(bytes);
    for (let n = 0; n < bytes; n += 65536) crypto.getRandomValues(state.subarray(n, Math.min(bytes, n + 65536)));
    const released: unknown[] = [];
    const note = { startTime: 1, disk: { id, moment: { at: moment, sum: 0 } }, history: [] };
    const why = await window.stores.machine.storeWithDisk(id, 'k', state, note, (kept) => released.push(kept)).then(() => null, (e: Error) => e.message);
    return [why, released];
  }, [DISK, at, size] as const);
  const session = await context.newCDPSession(page);
  const quota = (quotaSize: number) => session.send('Storage.overrideQuotaForOrigin', { origin: new URL(PICKER.url).origin, quotaSize });
  await quota(200_000);
  expect(await store(1, 3_000_000)).toEqual([expect.stringMatching(/^This browser has no room for it/), [null]]);
  await quota(1_000_000_000);
  expect(await store(2, 1000)).toEqual([null, [{ at: 2, sum: 0 }]]);
  await quota(200_000);
  expect(await store(3, 3_000_000)).toEqual([expect.stringContaining('is still there'), [{ at: 2, sum: 0 }]]);
});

test('the notice of a full browser can delete the saved state while a printer runs', async ({ context }) => {
  const page = await tab(context);
  expect(await save(page, 1)).toBeNull();
  await page.evaluate(([key, words]) => localStorage.setItem(key, JSON.stringify({ ...words, bytes: 1 })), [KEY, WORDS] as const);
  await view(page, true);
  const button = page.locator('body > button', { hasText: 'Delete the saved state' });
  await button.click();
  // The disk that waits for room is told after the state is gone.
  await expect(page.locator('body')).toHaveAttribute('data-dropped', '1');
  expect(await kept(page)).toBeNull();
  await expect(button).toBeHidden();
});

test('a saved state is told of and offered without room for the short notes of the page', async ({ context }) => {
  const page = await tab(context);
  await page.evaluate((key) => {
    localStorage.setItem(key, 'an earlier one');
    for (let size = 1 << 20; size > 0; size >>= 1) for (let i = 0; i < 12; i++) try { localStorage.setItem(`other-${size}-${i}`, 'x'.repeat(size)); } catch { break; }
  }, KEY);
  await view(page, true);
  await page.getByRole('button', { name: 'Save now' }).click();
  await expect(page.getByRole('status')).toHaveText(/^Saved at 1:30 of its own clock\./);
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), KEY)).toBeNull();
  const next = await tab(context);
  await view(next, false);
  await expect(offer(next)).toContainText('a printer with your own image, 1:30 after its power came on');
});

test('a state that an earlier version of the page saved is offered with the words from there', async ({ context }) => {
  const page = await tab(context);
  // Its note says nothing to the visitor.
  expect(await save(page, 1)).toBeNull();
  await page.evaluate(([key, words]) => localStorage.setItem(key, JSON.stringify({ ...words, bytes: 1 })), [KEY, WORDS] as const);
  await view(page, false);
  await expect(offer(page)).toContainText('Saved here on 23\u00a0December 2026 at 23:06: a printer with firmware 5.2.0, 1:30 after its power came on.');
  await expect(offer(page).getByRole('button', { name: 'Continue' })).toBeVisible();
});

test('a saved printer goes on in the declared successor of its emulator, and in its own if that cannot open it', async ({ context }) => {
  const page = await tab(context);
  const seen = await page.evaluate(async ([words]) => {
    const { state, SavedView, published, machineDirs, machineIn } = window.stores;
    const [present, before, first] = await machineDirs() as [string, string, string];
    const build = (dir: string) => state.stateKey(`${dir}qemu-system-arm.js`, []);
    const about = { ...words, build: await build(before) };
    await state.storeState('k', new Uint8Array(9), { startTime: 5, disk: null, history: [], about });
    const kept = async () => JSON.stringify(await state.keptState());
    const was = await kept();
    const names = [present, before, first].map((d) => machineIn(d)!) as [string, string, string];
    const all: unknown[] = [];
    const look = async (successors: { from: string; to: string }[], own: string) => {
      published.successors = successors;
      const machine = { shown: false, earlier: false, progress: () => null, build: async () => await build(own), disk: null, unopened: null as string | null, dropSaved: () => {} };
      const v = new SavedView(machine as unknown as ConstructorParameters<Stores['SavedView']>[0]);
      v.attach({ state: () => ({ phase: 'choose' }), subscribe: () => {}, stored: () => null } as unknown as Parameters<typeof v.attach>[0]);
      await v.refresh();
      const told = () => {
        const text = v.offer.textContent;
        return [v.emulator && [present, before, first].indexOf(v.emulator), v.savedBy && [present, before, first].indexOf(v.savedBy),
          text.includes('release that saved it'), text.includes('which replaces the one that saved it'), text.includes('could not open it'), v.unopened];
      };
      all.push(told());
      return { v, machine, told };
    };
    await look([], present);
    // The present emulator is the successor, then one of an earlier release is.
    const { v, machine, told } = await look([{ from: names[1], to: names[0] }], present);
    await look([{ from: names[1], to: names[2] }], present);
    machine.unopened = before;
    v.update();
    all.push(told());
    published.successors = [{ from: names[1], to: names[0] }];
    await v.refresh();
    all.push(told());
    return { all, same: await kept() === was };
  }, [{ ...WORDS, version: null }] as const);
  expect(seen).toEqual({ same: true, all: [
    [1, null, true, false, false, false],
    [null, 1, false, false, false, false],
    [2, 1, false, true, false, false],
    [1, null, true, false, true, true],
    [1, null, true, false, true, true],
  ] });
});

test('a save and a look that waited while another tab deleted the state go through', async ({ context }) => {
  const page = await tab(context);
  expect(await save(page, 1)).toBeNull();
  expect(await page.evaluate(async () => {
    const { state } = window.stores;
    let free = () => {};
    const held = new Promise<void>((done) => { free = done; });
    await new Promise<void>((has) => void navigator.locks.request('ad5m-vm-store', async () => {
      has();
      await held;
      await (await navigator.storage.getDirectory()).removeEntry('ad5m-vm', { recursive: true });
    }));
    const look = state.keptState().then((note) => note, (e: Error) => e.name);
    const stored = state.storeState('k', new Uint8Array(9), { startTime: 2, disk: null, history: [] }).then(() => 'stored', (e: Error) => e.name);
    // Both have asked for the lock by then.
    for (let n = 0; n < 100 && (await navigator.locks.query()).pending?.filter((l) => l.name === 'ad5m-vm-store').length !== 2; n++) await new Promise((r) => setTimeout(r, 50));
    free();
    return [await look, await stored];
  })).toEqual([null, 'stored']);
  expect(await kept(page)).toBe(2);
});

test('a state without any words can be deleted', async ({ context }) => {
  const page = await tab(context);
  expect(await save(page, 1)).toBeNull();
  await view(page, false);
  await expect(offer(page)).toContainText('an earlier version of this page could not note what it is');
  await expect(offer(page).getByRole('button', { name: 'Continue' })).toBeHidden();
  await offer(page).getByRole('button', { name: 'Delete the saved state' }).click();
  await expect(offer(page)).toBeHidden();
  await expect.poll(() => files(page)).toBe(0);
});

test('a saved state that cannot be read now is not taken for none', async ({ context }) => {
  const page = await tab(context);
  expect(await save(page, 1)).toBeNull();
  await page.evaluate(([key, words]) => {
    localStorage.setItem(key, JSON.stringify({ ...words, bytes: 1 }));
    const own = FileSystemFileHandle.prototype.getFile;
    FileSystemFileHandle.prototype.getFile = function () {
      return document.body.dataset.broken === '1' ? Promise.reject(new DOMException('no', 'NotReadableError')) : own.call(this);
    };
    document.body.dataset.broken = '1';
  }, [KEY, WORDS] as const);
  await view(page, false);
  await expect(offer(page)).toContainText('This browser could not read it now. Reload the page to try again.');
  await expect(offer(page).getByRole('button', { name: 'Continue' })).toBeHidden();
  // A disk that it may need stays too.
  expect(await page.evaluate((id) => window.stores.machine.resetToBase(id).then(() => null, (e: Error) => e.message), DISK)).toMatch(/^The saved state cannot be read now/);
  await page.evaluate((key) => { document.body.dataset.broken = '0'; localStorage.removeItem(key); }, KEY);
  expect(await kept(page)).toBe(1);
});

test('what a save replaces is told after a save in another tab too', async ({ context }) => {
  const [one, two] = [await tab(context), await tab(context)];
  for (const page of [one, two]) await view(page, true);
  await expect(one.getByText('A new save replaces')).toHaveCount(0);
  await two.getByRole('button', { name: 'Save now' }).click();
  await expect(one.getByText(/A new save replaces the one of .*: a printer with your own image, 1:30/)).toBeVisible();
  await two.evaluate(() => window.stores.state.dropState());
  await expect(one.getByText('A new save replaces')).toHaveCount(0);
});

test('what an installation from a stick changed is known after the restart, although the printer boots as before', async ({ context }) => {
  const page = await tab(context);
  const seen = await page.evaluate(async (id) => {
    const part = new Uint8Array(1);
    const boot = { kernel: part, dtb: part, logo: part, controllers: null, forgeX: null as string | null, software: '5.1.9', startedOnce: true, boot0: false };
    // Reads the boot files of the stored disk.
    globalThis.Worker = class extends EventTarget {
      postMessage() { setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: { type: 'boot', files: { ...boot } } }))); }
      terminate() {}
    } as unknown as typeof Worker;
    const own = await window.stores.machine.storedMachine({ moduleUrl: 'machine/qemu-system-arm.js', disk: { kind: 'blob', blob: new Blob() }, id, version: '5.1.9', restore: false });
    const look = async () => {
      const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks')).getDirectoryHandle(id);
      return { forgeX: own.forgeX, software: own.software, note: JSON.parse(await (await (await dir.getFileHandle('note.json')).getFile()).text()) as unknown };
    };
    const restart = async (now: Partial<typeof boot>) => {
      const vm = { readBoot: async () => ({ ...boot, ...now }) } as unknown as Parameters<NonNullable<typeof own.options.again>>[0];
      return { next: await own.options.again!(vm, 5) !== null, ...await look() };
    };
    return [await look(), await restart({ software: '5.2.0' }), await restart({ software: '5.2.0', forgeX: '1.4.2' }), await restart({ kernel: new Uint8Array(2), software: '5.2.0' })];
  }, DISK);
  const at = (software: string, forgeX: string | null) => ({ software, forgeX, note: { version: '5.1.9', recipe: null, software, forgeX } });
  expect(seen).toEqual([at('5.1.9', null), { next: false, ...at('5.2.0', null) }, { next: false, ...at('5.2.0', '1.4.2') }, { next: true, ...at('5.2.0', null) }]);
});

test('a machine that a page of before saved goes on with its direct start, and a new start takes the boot loader', async ({ context }) => {
  const page = await tab(context);
  const seen = await page.evaluate(async (id) => {
    const part = new Uint8Array(1);
    const boot = { kernel: part, dtb: part, logo: part, controllers: null, forgeX: null, software: '5.2.0', startedOnce: true, boot0: false };
    let read = boot;
    globalThis.Worker = class extends EventTarget {
      postMessage() { setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: { type: 'boot', files: read } }))); }
      terminate() {}
    } as unknown as typeof Worker;
    const open = async (restore: boolean) => {
      const m = await window.stores.machine.storedMachine({ moduleUrl: 'machine/qemu-system-arm.js', disk: { kind: 'blob', blob: new Blob() }, id, version: '5.2.0', restore });
      m.free();
      return m;
    };
    const how = (m: Awaited<ReturnType<typeof open>>) => [m.restored, m.direct, m.options.args.includes('-kernel'), m.options.files?.length];
    const keep = (m: Awaited<ReturnType<typeof open>>) => m.keep({ data: new Uint8Array(9), moment: { at: 0, sum: 0 } }, { version: '5.2.0', at: 1, own: 1, build: 'b', recipe: null }, [], null, () => {});
    // The arguments of the direct start are those of before, see share-link.test.ts.
    await keep(await open(false));
    read = { ...boot, boot0: true };
    const old = await open(true);
    const kernel = async (m: typeof old) => await m.options.again!({ readBoot: async () => ({ ...read, kernel: new Uint8Array(2) }) } as unknown as Parameters<NonNullable<typeof m.options.again>>[0], 5) !== null;
    const all = [how(old), await kernel(old)];
    const fresh = await open(false);
    // U-Boot takes a new kernel from the disk itself.
    all.push(how(fresh), await kernel(fresh));
    await keep(fresh);
    return [...all, how(await open(true))];
  }, DISK);
  expect(seen).toEqual([[true, true, true, 3], true, [false, false, false, 0], false, [true, false, false, 0]]);
});

test('a kept printer keeps the eMMC that it had, and a new one gets that of the emulator', async ({ context }) => {
  const page = await tab(context);
  const seen = await page.evaluate(async () => {
    const part = new Uint8Array(1);
    const files = { kernel: part, dtb: part, logo: part, controllers: null, forgeX: null, software: '5.2.0', startedOnce: true, boot0: true };
    globalThis.Worker = class extends EventTarget {
      postMessage() { setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: { type: 'boot', files } }))); }
      terminate() {}
    } as unknown as typeof Worker;
    const all = await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks', { create: true });
    const file = async (id: string, name: string, text: string) => {
      const out = await (await (await all.getDirectoryHandle(id, { create: true })).getFileHandle(name, { create: true })).createWritable();
      await out.write(text);
      await out.close();
    };
    const written = async (id: string) => { for (const name of ['data', 'index']) await file(id, name, 'x'); };
    const open = async (id: string, emmc?: 'hs200', version: string | null = '5.2.0') => {
      const m = await window.stores.machine.storedMachine({ moduleUrl: 'machine/qemu-system-arm.js', disk: { kind: 'blob', blob: new Blob() }, id, version, restore: false, ...(emmc && { emmc }) });
      m.free();
      return m.options.args[1];
    };
    const [old, fresh] = ['c'.repeat(64), 'd'.repeat(64)];
    await written(old);
    await file(old, 'note.json', '{"version":"5.2.0","recipe":null,"forgeX":null}');
    const seen = [await open(old, 'hs200'), await open(old, 'hs200'), await open(fresh, 'hs200')];
    await written(fresh);
    // In an emulator without the mode, and back.
    seen.push(await open(fresh), await open(fresh, 'hs200'));
    // Reset, it is a new one.
    await window.stores.machine.resetToBase(old);
    seen.push(await open(old, 'hs200'));
    const own = ['e'.repeat(64), 'f'.repeat(64)] as const;
    await written(own[0]);
    await file(own[0], 'note.json', '{"version":null,"recipe":null,"forgeX":null}');
    seen.push(await open(own[0], 'hs200', null), await open(own[1], 'hs200', null));
    await written(own[1]);
    seen.push(await open(own[1], 'hs200', null));
    const damaged = '9'.repeat(64);
    await written(damaged);
    await file(damaged, 'note.json', '{"version":"5.');
    return [...seen, await open(damaged, 'hs200')];
  });
  const [none, fast] = ['ad5m', 'ad5m,emmc=hs200'];
  expect(seen).toEqual([none, none, fast, none, fast, fast, none, fast, fast, none]);
});

/** Arguments that the page of v1.0.0 gave QEMU for a disk without controllers' boot program. */
const FIRST_ARGS = ['-M', 'ad5m', '-kernel', '/uImage', '-dtb', '/sunxi.dtb', '-global', 't113-de.boot-logo=/bootlogo.bmp', '-seed', '1', '-rtc', 'base=1970-01-01T00:00:00,clock=vm',
  '-display', 'none', '-monitor', 'none', '-nic', 'none', '-chardev', 'wasm,id=con', '-serial', 'chardev:con', '-icount', 'shift=0,sleep=on,catchup=on',
  '-global', 'ad5m-usb-stick.image=json:{"driver":"ad5m-chunk","slot":"usb"}', '-drive', 'if=sd,index=0,driver=ad5m-chunk,size=8589934592'];

test('a machine stored by the page of v1.0.0 goes on, and one with a note that says more stays without going on', async ({ context }) => {
  const page = await tab(context);
  const seen = await page.evaluate(async ([id, args]) => {
    const part = new Uint8Array(1);
    const files = { kernel: part, dtb: part, logo: part, controllers: null, forgeX: null, software: '5.2.0', startedOnce: true, boot0: true };
    globalThis.Worker = class extends EventTarget {
      postMessage() { setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: { type: 'boot', files } }))); }
      terminate() {}
    } as unknown as typeof Worker;
    const moduleUrl = 'machine/qemu-system-arm.js';
    const key = await window.stores.state.stateKey(moduleUrl, [id, ...args]);
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-vm', { create: true });
    const write = async (name: string, data: Blob) => await data.stream().pipeTo(await (await dir.getFileHandle(name, { create: true })).createWritable());
    await write(`${key}-1.part`, await new Response(new Blob(['state']).stream().pipeThrough(new CompressionStream('gzip'))).blob());
    const open = async (more: object) => {
      await write(`${key}-1.ok`, new Blob([JSON.stringify({ startTime: 7000, disk: { id, moment: { at: 0, sum: 0 } }, history: [], ...more })]));
      const m = await window.stores.machine.storedMachine({ moduleUrl, disk: { kind: 'blob', blob: new Blob() }, id, version: '5.2.0', restore: true, emmc: 'hs200', timed: true });
      m.free();
      return [m.restored, m.direct, m.seed ?? null, m.emmc ?? null, m.timed ?? null, m.options.args.includes('t113-smhc.timing=on'), m.startTime === 7000, m.options.args.includes('-kernel'), m.options.args[1], (await window.stores.state.keptState())?.disk?.id === id];
    };
    return [await open({}), await open({ cpu: 'fast' })];
  }, [DISK, FIRST_ARGS] as const);
  expect(seen).toEqual([
    [true, true, null, null, null, false, true, true, 'ad5m', true],
    [false, false, null, 'hs200', true, true, false, false, 'ad5m,emmc=hs200', true],
  ]);
});

test('a reset takes the print on the bed along with the saved state', async ({ context }) => {
  const page = await tab(context);
  const names = () => page.evaluate(async () => {
    const all: string[] = [];
    for await (const n of (await navigator.storage.getDirectory()).keys()) all.push(n);
    return all;
  });
  const reset = async (id: string) => page.evaluate(async ([module, disk]) => {
    const { browserDisks } = await import(module) as typeof import('../../../web/src/ui/disks.ts');
    await browserDisks.reset(disk);
  }, [new URL('/' + PICKER.base.split('/')[1] + '/@fs' + fileURLToPath(new URL('../../../web/src/ui/disks.ts', import.meta.url)), PICKER.url).href, id] as const);
  await page.evaluate(async (id) => {
    const { state, plastic, disk } = window.stores;
    for (const d of [id, 'b'.repeat(64)]) await disk.noteDisk(d, { version: '5.2.0', recipe: null, forgeX: null, software: null });
    await state.storeState('k', new Uint8Array(9), { startTime: 1, disk: { id, moment: { at: 40, sum: 1 } }, history: [] });
    await plastic.storePlastic({ count: 1, tEnd: new Float64Array(1), f32: new Float32Array(6), meta: new Uint32Array(1) });
  }, DISK);
  await reset('b'.repeat(64));
  expect(await names()).toContain('ad5m-emulator-print');
  await reset(DISK);
  expect(await names()).not.toContain('ad5m-emulator-print');
});

test('a tab gets the stored stick once the tab that had it is closed', async ({ context }) => {
  const [one, two, three] = [await tab(context), await tab(context), await tab(context)];
  const look = (page: Page) => page.evaluate(async () => {
    const stick = await (window.stick ??= window.stores.StickStore.open());
    return { changed: await stick.look(500), why: stick.lasting, files: stick.entries.map((e) => e.path), plugged: stick.plugged };
  });
  const add = (page: Page, name: string) => page.evaluate(async (n) => {
    const stick = await (window.stick ??= window.stores.StickStore.open());
    await stick.add([{ name: n, data: new Blob(['G28']) }]);
    stick.setPlugged(true);
  }, name);
  await add(one, 'a.gcode');
  await add(three, 'c.gcode');
  for (const page of [two, three]) expect(await look(page)).toMatchObject({ changed: false, why: expect.stringContaining('is in use in another tab') });
  await one.close();
  // The browser frees the lock of a closed tab a moment later.
  await two.evaluate(() => navigator.locks.request('ad5m-stick', () => {}));
  // Its own files would be lost.
  expect(await look(three)).toEqual({ changed: true, why: expect.stringMatching(/is free again.*Reload the page/), files: ['c.gcode'], plugged: true });
  // A stick that cannot be read is not taken, or the next change would write over it.
  expect(await two.evaluate(async () => {
    const whole = FileSystemDirectoryHandle.prototype.getFileHandle;
    FileSystemDirectoryHandle.prototype.getFileHandle = () => Promise.reject(new DOMException('for the test', 'InvalidStateError'));
    try { return await (await window.stick!).look(500).then(() => 'taken', (e: Error) => e.name); } finally { FileSystemDirectoryHandle.prototype.getFileHandle = whole; }
  })).toBe('InvalidStateError');
  expect(await look(two)).toEqual({ changed: true, why: null, files: ['a.gcode'], plugged: false });
  expect(await look(three)).toMatchObject({ changed: true, why: expect.stringContaining('is in use in another tab') });
});

test('the stick of a full browser stays as it was, and that of a deleted store asks for a reload', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium lets a test set the quota and delete the data.');
  const page = await tab(context);
  const session = await context.newCDPSession(page);
  const origin = new URL(PICKER.url).origin;
  const add = (name: string, bytes: number) => page.evaluate(async ([n, size]) => {
    const stick = await (window.stick ??= window.stores.StickStore.open());
    const said = await stick.add([{ name: n, data: new Blob([new Uint8Array(size)]) }]).then(() => null, (e: Error) => e.message);
    return [said, stick.entries.map((e) => e.path)];
  }, [name, bytes] as const);
  expect(await add('a.gcode', 10)).toEqual([null, ['a.gcode']]);
  await session.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 200_000 });
  expect(await add('b.gcode', 5_000_000)).toEqual([expect.stringMatching(/^This browser has no room for that\. The stick is unchanged\./), ['a.gcode']]);
  await session.send('Storage.overrideQuotaForOrigin', { origin });
  await session.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
  expect(await add('b.gcode', 10)).toEqual([expect.stringContaining('Reload the page'), ['a.gcode']]);
});

test('a disk that was deleted while its printer runs is not taken for a full browser', async ({ context, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium lets a test delete the data.');
  const page = await tab(context);
  const session = await context.newCDPSession(page);
  const origin = new URL(PICKER.url).origin;
  // As the worker of a running printer has it.
  const write = (n: number) => page.evaluate(async ([id, value, base]) => {
    window.disk ??= new Worker(URL.createObjectURL(new Blob([`
      let store, disk;
      onmessage = async ({ data: [id, value, from] }) => {
        try {
          store ??= await import(from);
          disk ??= (await store.openChanges(id, 1 << 20)).changes;
          disk.write(0, new Uint8Array(value * 4096).fill(value));
          disk.flush();
          const [first] = await disk.read(0, 512, () => { throw new Error('not written'); });
          postMessage(first);
        } catch (e) { postMessage((await store.whyFailed(id, e)).message); }
      };`], { type: 'text/javascript' })), { type: 'module' });
    const { disk } = window;
    const said = new Promise((r) => { disk.onmessage = (e) => r(e.data); });
    disk.postMessage([id, value, base]);
    return said;
  }, [DISK, n, new URL('/' + PICKER.base.split('/')[1] + '/@fs' + fileURLToPath(new URL('../../../web/src/vm/disk-store.ts', import.meta.url)), PICKER.url).href] as const);
  expect(await write(1)).toBe(1);
  await session.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
  expect(await write(200)).toContain('no space left for the printer\'s disk. Make room');
  // A second printer gets files of its own.
  expect(await page.evaluate((id) => window.stores.disk.openChanges(id, 1 << 20).then(() => null, (e: Error) => e.message), 'f'.repeat(64)))
    .toContain('no space left for the printer\'s disk. Make room');
  await session.send('Storage.overrideQuotaForOrigin', { origin });
  const check = () => page.evaluate((id) => window.stores.disk.checkDisk(id).then(() => null, (e: Error) => e.message), DISK);
  expect(await check()).toBeNull();
  await session.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
  // Before a save, which may have nothing to write.
  expect(await check()).toContain('this browser has deleted what the page had stored');
  expect(await write(2)).toContain('this browser has deleted what the page had stored');
});

test('a disk with a damaged note is not taken for that of an own image', async ({ context }) => {
  const page = await tab(context);
  const disks = await page.evaluate(async () => {
    const all = await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks', { create: true });
    for (const [id, note] of [['bad', '{"version":"5.'], ['own', '{"version":null}'], ['old', '{"version":"5.2.0"}']] as const) {
      const dir = await all.getDirectoryHandle(id, { create: true });
      for (const [name, text] of [['data', 'x'], ['index', 'x'], ['note.json', note]] as const) {
        const out = await (await dir.getFileHandle(name, { create: true })).createWritable();
        await out.write(text);
        await out.close();
      }
    }
    return (await window.stores.disk.storedDisks()).map((d) => [d.id, d.version, d.unnoted === true]).sort();
  });
  expect(disks).toEqual([['bad', null, true], ['old', '5.2.0', false], ['own', null, false]]);
});
