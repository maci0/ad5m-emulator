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

const files = (page: Page) => page.evaluate(async () => {
  const names: string[] = [];
  for await (const n of (await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-vm')).keys()) names.push(n);
  return names.length;
});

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
  expect(await page.evaluate((id) => window.stores.disk.noteDisk(id, '5.2.0', null, null).then(() => null, (e: Error) => e.message), DISK))
    .toContain('no space left for the printer\'s disk. Make room');
});

test('the notice of a full browser can delete the saved state while a printer runs', async ({ context }) => {
  const page = await tab(context);
  expect(await save(page, 1)).toBeNull();
  await page.evaluate(async (module) => {
    const { SavedView } = await import(module) as typeof import('../../../web/src/ui/saved.ts');
    localStorage.setItem('ad5m-emulator-saved', '{"version":"5.2.0","at":1,"own":1,"bytes":1,"build":"b","recipe":null}');
    const machine = { shown: false, earlier: false, progress: () => null, build: async () => 'b', dropSaved: () => { document.body.dataset.dropped = '1'; } };
    document.body.append(new SavedView(machine as unknown as ConstructorParameters<typeof SavedView>[0]).drop);
  }, new URL('/' + PICKER.base.split('/')[1] + '/@fs' + fileURLToPath(new URL('../../../web/src/ui/saved.ts', import.meta.url)), PICKER.url).href);
  const button = page.getByRole('button', { name: 'Delete the saved state' });
  await button.click();
  // The disk that waits for room is told after the state is gone.
  await expect(page.locator('body')).toHaveAttribute('data-dropped', '1');
  expect(await kept(page)).toBeNull();
  await expect(button).toBeHidden();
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
