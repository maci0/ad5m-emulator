// What the page asks when it opens, the switch in its header and the address
// that starts the real firmware. No emulator is behind this site: the starts
// end with the download.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { type ElementHandle, expect, type Page, test } from '@playwright/test';
import EXAMPLES from '../../web/src/examples/list.json' with { type: 'json' };
import list from '../../web/src/disk/published-packs.json' with { type: 'json' };
import { DiskChanges, type SyncFile } from '../../web/src/disk/changes.ts';
import { encodeLink } from '../../web/src/twin/share-link.ts';
import { ad5mMachine } from '../../web/src/vm/ad5m.ts';
import { OLD, served, type Version } from './machine/recipes.ts';
import { basePack, pack } from './picker/fixtures.ts';
import { MACHINE, PICKER, REMOTE } from './run.ts';

// Software rendering keeps a CI runner busy for 10 to 20 s per load.
test.describe.configure({ timeout: 90_000 });

/**
 * Waits for what comes, up to the limit of the test. Drawn in software on a busy computer, one frame can take longer than
 * the 5 s of an expect, and nothing in the page answers meanwhile.
 */
const COMES = { timeout: 0 } as const;
test.use({ viewport: { width: 900, height: 640 }, reducedMotion: 'reduce', serviceWorkers: 'block' });

/** Opens the page. FlashForge's server refuses, and the archive stalls after the first of 6.5 MB. Counts the parts that were asked for. */
async function open(page: Page, hash = ''): Promise<{ parts: number }> {
  const asked = { parts: 0 };
  await page.route(/\/firmware\/([\d.]+)-\w+\/recipe\.json$/, async (route) => {
    const [, version, name] = /\/firmware\/([\d.]+)-(\w+)/.exec(route.request().url())!;
    await route.fulfill({ contentType: 'application/json', body: served(version as Version, name === OLD.name) });
  });
  page.on('request', (r) => { if (r.url().startsWith(REMOTE.url)) asked.parts++; });
  await page.goto(MACHINE.url + hash);
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  return asked;
}

const card = (page: Page) => page.getByRole('region', { name: 'What this page shows' });
/** The way to the real firmware on it. It stands first only if the printers were read before the question. */
const mine = (page: Page) => card(page).locator('[data-way="real"]');
const both = (page: Page) => page.getByRole('group', { name: 'What this page shows' });
const real = (page: Page) => both(page).getByRole('button', { name: /^Real firmware/ });

test('the page asks what to show, and plays on meanwhile', async ({ page }) => {
  const asked = await open(page);
  await expect(card(page).getByRole('button')).toHaveText([/^Watch the simulated run/, /^Run the real firmware/, 'Print a G-code file', 'Print an example', 'Another version, a file or your own image']);
  // 6.5 MiB of the package, a small pack, and the pinned emulator.
  // The question comes after 3 s, and the sizes when the recipes and the storage have been read.
  await expect(card(page)).toContainText(/runs in this browser\. The first start downloads up to 1[23]\sMB, then takes about two minutes/, { timeout: 20_000 });
  await expect(both(page).getByRole('button')).toHaveText(['Simulated run, no firmware', 'Real firmware']);
  await expect(both(page).getByRole('button', { name: 'Simulated run' })).toHaveAttribute('aria-pressed', 'true');

  // The printer stands above it and can be turned, which is an answer too.
  const [view, box] = [(await page.locator('#view').boundingBox())!, (await card(page).boundingBox())!];
  expect(box.y).toBeGreaterThan(view.y + view.height * 0.5);
  const camera = () => page.locator('#view').getAttribute('data-camera');
  await expect.poll(camera).toBeTruthy();
  const before = await camera();
  await page.mouse.move(view.x + 200, view.y + 100);
  await page.mouse.down();
  await page.mouse.move(view.x + 300, view.y + 100, { steps: 4 });
  await page.mouse.up();
  await expect(card(page)).toBeHidden();
  await expect.poll(camera).not.toBe(before);

  // Escape is one, from anywhere.
  await page.reload();
  await expect(card(page)).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Escape');
  await expect(card(page)).toBeHidden();
  await expect(page.locator('#start')).toBeHidden();

  // The button is the plain way, also with the keyboard.
  await page.reload();
  await card(page).getByRole('button', { name: /^Watch/ }).press('Enter', { timeout: 60_000 });
  await expect(card(page)).toBeHidden();
  await expect(both(page).getByRole('button', { name: 'Simulated run' })).toBeFocused();
  expect(asked.parts).toBe(0);
});

test('no link takes the place of the page, where it would switch off a printer that runs', async ({ page }) => {
  await open(page);
  await real(page).click();
  await expect(page.locator('#start')).toBeVisible();
  const links = await page.locator('a[href]').evaluateAll((all) => all.map((a) => [a.textContent, (a as HTMLAnchorElement).target]));
  expect(links.map(([text]) => text)).toEqual(expect.arrayContaining(['Licences and source code', 'releases of Forge-X']));
  // A package of the maker is saved as a file.
  expect(links.filter(([text, target]) => target !== '_blank' && !text?.startsWith('Download '))).toEqual([]);
});

test('the real firmware starts from the choice, and the switch tells how far it is', async ({ page }) => {
  await open(page);
  await card(page).getByRole('button', { name: /^Run the real firmware/ }).click();
  await expect(card(page)).toBeHidden();
  const panel = page.locator('#start');
  await expect(panel.getByRole('heading', { name: 'Start the real firmware' })).toBeVisible();
  await expect(panel).toContainText('Downloading firmware 5.2.0', COMES);
  await expect(real(page)).toHaveText(/^Real firmware loading, \d+ % Progress$/);
  await expect(real(page)).toHaveAttribute('aria-pressed', 'false');
  // It goes on behind the closed panel.
  await real(page).click();
  await expect(panel).toBeHidden();
  await expect(real(page)).toHaveText(/loading, \d+ %/);
  await real(page).click();
  await panel.getByRole('button', { name: 'Cancel' }).click();
  await expect(real(page)).toHaveText('Real firmware');
  await expect(panel.getByRole('button', { name: /^Download \d+ MB and start$/ })).toBeVisible();
});

test('the card is whole and leaves the printer in view on every screen', async ({ page }) => {
  await open(page);
  // The text is longer until the sizes of the download have been read.
  await expect(card(page)).toContainText(/downloads up to \d+\sMB/, { timeout: 20_000 });
  for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 600], [844, 390], [390, 844], [360, 640], [320, 568]] as const) {
    await page.setViewportSize({ width, height });
    const at = `${width}x${height}`;
    await expect.poll(async () => {
      const [view, box] = [(await page.locator('#view').boundingBox())!, (await card(page).boundingBox())!];
      return box.x >= view.x && box.y >= view.y && box.x + box.width <= view.x + view.width && box.y + box.height <= view.y + view.height;
    }, { ...COMES, message: at }).toBe(true);
    // Text that is wider than its button, or a header wider than the page.
    expect(await page.locator('.choice, .choice button, .head, .switch .tag').evaluateAll((all) => all.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className)), at).toEqual([]);
    // The note about the project shows beside it.
    await page.locator('#note').click({ trial: true, timeout: 5000 });
    const free = await page.evaluate(() => {
      const [v, c] = ['#view', '.choice'].map((q) => document.querySelector(q)!.getBoundingClientRect()) as [DOMRect, DOMRect];
      return Math.max((c.top - v.top) / v.height, (c.left - v.left) / v.width);
    });
    // Only on the smallest one does the printer stand behind the card. On a slow computer the card
    // comes before the sizes and keeps a line free for them: 0.39 instead of 0.42 at 360x640.
    if (width > 320) expect(free, at).toBeGreaterThan(0.38);
  }
});

test('the start panel is not wider than its window', async ({ page }) => {
  await open(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await card(page).getByRole('button', { name: /^Another version/ }).click();
  const panel = page.locator('#start');
  await expect(panel.getByRole('button', { name: 'Files on the stick' })).toBeVisible();
  expect(await panel.evaluate((e) => [e.scrollLeft, e.scrollWidth - e.clientWidth])).toEqual([0, 0]);
});

test('the header holds the longest words of a printer that starts or runs', async ({ page }) => {
  await open(page);
  // No emulator is here: the switch gets the words that told() has for one.
  const head = (now: string, unit: string, rest: string, act: string, stage: string) => page.evaluate(([now, unit, rest, act, stage]) => {
    const [other, real] = document.querySelectorAll<HTMLElement>('.tag');
    other!.textContent = 'Recording';
    other!.ariaPressed = 'false';
    real!.ariaPressed = 'true';
    real!.innerHTML = `<strong>Real firmware</strong> <span class="now">${now}<span class="unit">${unit}</span>${rest}</span> <span class="act">${act}</span><svg class="icon"></svg>`;
    const read = document.querySelector('#read')!;
    read.firstElementChild!.toggleAttribute('hidden', false);
    const all = [document.querySelector('.head h1')!, other!, real!, document.querySelector('#dock-toggle')!, ...read.children];
    [stage!, '220 °C', '110 °C'].forEach((text, i) => (read.children[i]!.lastElementChild!.textContent = text));
    const boxes = all.map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0);
    const over = boxes.some((a, i) => boxes.some((b, k) => k > i && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1.5));
    return !over && boxes.every((r) => r.left >= 0 && r.right <= innerWidth);
  }, [now, unit, rest, act, stage]);
  for (const [width, height] of [[1366, 768], [1020, 600], [900, 640], [861, 600], [844, 390], [768, 1024], [640, 360], [600, 800], [390, 844], [360, 640], [320, 568]] as const) {
    await page.setViewportSize({ width, height });
    const at = `${width}x${height}`;
    await expect.poll(() => head('installing', ', 0.88×', ', 12:34', 'Progress', 'Boot ROM'), at).toBe(true);
    await expect.poll(() => head('0.88×', ' speed', ', 2:34:05', 'Save or stop', 'Running'), { ...COMES, message: at }).toBe(true);
  }
});

test('the header holds the simulated run together with a printer that loads or starts behind it', async ({ page }) => {
  await open(page);
  await expect(both(page).getByRole('button', { name: 'Simulated run' })).toContainText('no firmware');
  const wide = (now: string) => page.evaluate((now) => {
    const [, real] = document.querySelectorAll('.tag');
    if (real) real.innerHTML = `<strong>Real firmware</strong> <span class="now">${now}</span> <span class="act">Progress</span><svg class="icon"></svg>`;
    const words = ['108 of 190', '220 °C', '110 °C', '130.52 mm'];
    document.querySelectorAll('#read > * > :last-child').forEach((e, i) => { e.textContent = words[i] ?? ''; });
    const boxes = [...document.querySelectorAll('.head h1, .tag, #dock-toggle, #read > *')].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0);
    const over = boxes.some((a, i) => boxes.some((b, k) => k > i && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1.5));
    // Or the whole page can be pushed aside.
    return `${boxes.length} boxes, ${over ? 'overlap, ' : ''}${document.documentElement.scrollWidth - innerWidth}`;
  }, now);
  for (const [width, height] of [[1366, 768], [1100, 700], [1021, 700], [1020, 600], [932, 430], [900, 600], [861, 600], [861, 430], [844, 390], [768, 1024], [390, 844], [320, 568]] as const) {
    await page.setViewportSize({ width, height });
    for (const now of ['starting, 12:34', 'waiting for a file']) await expect.poll(() => wide(now), { ...COMES, message: `${width}x${height} ${now}` }).toMatch(/^[4-8] boxes, 0$/);
  }
});

test('all other ways to start stand behind one button', async ({ page }) => {
  await open(page);
  await card(page).getByRole('button', { name: /^Another version/ }).click();
  await expect(card(page)).toBeHidden();
  await expect(page.locator('#start').getByRole('combobox', { name: 'Version' })).toBeVisible();
  await expect(page.locator('#start').getByText('Image of your own printer')).toBeVisible();
});

test('an address starts the real firmware, with the download in view', async ({ page }) => {
  const asked = await open(page, '#run=5.1.9');
  const panel = page.locator('#start');
  await expect(panel).toContainText('Downloading firmware 5.1.9', COMES);
  await expect(panel.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await expect(card(page)).toBeHidden();
  expect(page.url()).toBe(`${MACHINE.url}#run=5.1.9`);
  await panel.getByRole('button', { name: 'Cancel' }).click();
  await expect(panel.getByRole('button', { name: /^Download/ })).toBeVisible();

  // Typed over the address of the open page: a version that is not offered.
  const parts = asked.parts;
  await page.evaluate(() => { location.hash = '#run=4.0.0'; });
  await expect(panel.getByRole('alert')).toHaveText('This page does not offer firmware 4.0.0. Choose another one.');
  expect(asked.parts).toBe(parts);
  await page.evaluate(() => { location.hash = '#run'; });
  await expect(panel).toContainText('Downloading firmware 5.2.0', COMES);
});

/** As the page names the disk made from a recipe. */
const diskOf = (version: Version, old = false) => createHash('sha256').update(served(version, old)).digest('hex');
const PRINTER = { id: diskOf('5.1.9'), note: { version: '5.1.9', forgeX: '1.4.2' } };

/** Leaves the disks of printers in this browser, without their contents, and opens the page again. The last one was used last. */
async function withPrinter(page: Page, ...printers: { id: string; note: object }[]): Promise<void> {
  await open(page);
  await page.evaluate(async (all) => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks', { create: true });
    for (const { id, note } of all) {
      const disk = await root.getDirectoryHandle(id, { create: true });
      for (const [name, text] of [['data', 'x'], ['index', 'x'], ['note.json', JSON.stringify(note)]] as const) {
        const out = await (await disk.getFileHandle(name, { create: true })).createWritable();
        await out.write(text);
        await out.close();
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }, printers.length > 0 ? printers : [PRINTER]);
  await page.reload();
}

test('a printer from an earlier visit comes first', async ({ page }) => {
  await withPrinter(page);
  await expect(mine(page)).toHaveText(/^Go on with your printer, firmware 5\.1\.9.*with Forge-X 1\.4\.2 and the disk as you left it/, { timeout: 60_000 });
  await mine(page).click();
  await expect(page.locator('#start')).toContainText('Downloading firmware 5.1.9', COMES);
});

/** As the page names the emulator that a state was saved in. */
const EMULATOR = createHash('sha256').update(list.qemu.wasm.sha256).digest('hex').slice(0, 24);

/** A state of the printer, saved before the disk got its last entries. */
async function withSaved(page: Page): Promise<void> {
  await withPrinter(page);
  // The page of a printer that looks and finds no state takes away the note of one that is written meanwhile. This one looks for nothing.
  await page.goto(`${MACHINE.url}licences.html`);
  await page.evaluate(async ([id, build]) => {
    const root = await navigator.storage.getDirectory();
    const write = async (dir: string[], name: string, text: string) => {
      let d = root;
      for (const n of dir) d = await d.getDirectoryHandle(n, { create: true });
      const out = await (await d.getFileHandle(name, { create: true })).createWritable();
      await out.write(text);
      await out.close();
    };
    // The disk was one entry long at the save.
    await write(['ad5m-disks', id], 'index', 'x'.repeat(4096));
    await write(['ad5m-vm'], 'abc-1.part', 'x');
    await write(['ad5m-vm'], 'abc-1.ok', JSON.stringify({ startTime: 1, disk: { id, moment: { at: 40, sum: 1 } }, history: [] }));
    localStorage.setItem('ad5m-emulator-saved', JSON.stringify({ version: '5.1.9', at: new Date(2026, 11, 23, 23, 6).getTime(), own: 1445, bytes: 1, build, recipe: null }));
  }, [PRINTER.id, EMULATOR] as const);
  await page.goto(MACHINE.url);
}

/** From the next load on, the page gets no answer about the printers until `release`. */
async function holdPrinters(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('hold') === null) return;
    const own = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
    const held = new Promise<void>((go) => addEventListener('release', () => go(), { once: true }));
    FileSystemDirectoryHandle.prototype.getDirectoryHandle = async function (name, options) {
      if (name === 'ad5m-disks') await held;
      return own.call(this, name, options);
    };
  });
}

/** The page has drawn itself in its new size. This, and a read after it, has only the limit of the test: see COMES. */
const drawn = (page: Page) => page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); }));

test('a saved state stays in reach when its printer ran on after the save', async ({ page }) => {
  await withSaved(page);
  await page.reload();
  // The order of the first two depends on what the page knew when it asked: a late answer moves no button.
  await expect(mine(page)).toHaveText(/^Go on with your printer, firmware 5\.1\.9/, { timeout: 60_000 });
  await expect(card(page).getByRole('button', { name: /^Go back to the state saved on 23\sDecember 2026 at 23:06$/ })).toBeVisible({ timeout: 30_000 });
  await expect(card(page).getByRole('button', { name: /^Watch the simulated run|^Another version, a file or your own image$|^Print a G-code file$|^Print an example$/ })).toHaveCount(4);
  // With one more link the card is taller: its first line stays below the header, its last one can be reached.
  // 320x400 leaves the view as low as a phone of 320x568 does with the time bar of a recording and buttons for fingers.
  for (const [width, height] of [[1366, 768], [844, 390], [390, 844], [320, 400]] as const) {
    await page.setViewportSize({ width, height });
    const at = `${width}x${height}`;
    await drawn(page);
    const [view, box, first] = [(await page.locator('#view').boundingBox())!, (await card(page).boundingBox())!, (await card(page).getByRole('button').first().boundingBox())!];
    expect(box.y - view.y, at).toBeGreaterThanOrEqual(0);
    expect(first.y, at).toBeGreaterThanOrEqual(box.y);
    expect(first.y + first.height, at).toBeLessThanOrEqual(box.y + box.height);
    await card(page).getByRole('button', { name: 'Print a G-code file' }).click({ trial: true });
  }
  await card(page).getByRole('button', { name: 'Go back to the state' }).click();
  await expect(card(page)).toBeHidden();
  await expect(page.locator('#start')).toContainText('what was written or installed after it is lost');
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeInViewport();
});

test('a saved state that is read only after the question gets its link without a move of the buttons', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await holdPrinters(page);
  await withSaved(page);
  await page.evaluate(() => sessionStorage.setItem('hold', '1'));
  await page.reload();
  await expect(mine(page)).toHaveText(/^Run the real firmware/, { timeout: 60_000 });
  const back = card(page).getByRole('button', { name: 'Go back to the state' });
  await expect(back).toHaveCount(0);
  const places = () => card(page).locator('button').evaluateAll((all) => all.map((b) => { const r = b.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); }));
  const before = await places();
  await page.evaluate(() => { dispatchEvent(new Event('release')); });
  await expect(back).toBeVisible({ timeout: 30_000 });
  await expect(mine(page)).toHaveText(/^Go on with your printer, firmware 5\.1\.9/);
  expect(await places()).toEqual(before);
});

for (const width of [900, 390]) {
  test(`a printer that is read only after the question takes the place of a new one, ${width} px wide`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await holdPrinters(page);
    await withPrinter(page);
    await page.evaluate(() => sessionStorage.setItem('hold', '1'));
    await page.reload();
    await expect(mine(page)).toHaveText(/^Run the real firmware/, { timeout: 60_000 });
    const places = () => card(page).getByRole('button').evaluateAll((all) => all.map((b) => { const r = b.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); }));
    const before = await places();
    await mine(page).focus();
    await page.evaluate(() => { dispatchEvent(new Event('release')); });
    await expect(mine(page)).toHaveText(/^Go on with your printer, firmware 5\.1\.9.*with Forge-X 1\.4\.2 and the disk as you left it/, COMES);
    await expect(mine(page)).toBeFocused();
    expect(await places()).toEqual(before);
    await page.keyboard.press('Enter');
    await expect(page.locator('#start')).toContainText('Downloading firmware 5.1.9', COMES);
  });
}

test('a question about a stored printer stays while the disks are read again', async ({ page }) => {
  await withPrinter(page);
  await expect(card(page)).toBeVisible({ timeout: 60_000 });
  // The panel reads them when it opens. Hold that reading until the question is there.
  await page.evaluate(() => {
    const own = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
    const held = new Promise<void>((go) => addEventListener('release', () => go(), { once: true }));
    FileSystemDirectoryHandle.prototype.getDirectoryHandle = async function (name, options) {
      if (name === 'ad5m-disks') await held;
      const dir = await own.call(this, name, options);
      if (name === 'ad5m-disks') setTimeout(() => { document.body.dataset.read = '1'; }, 300);
      return dir;
    };
  });
  await real(page).click();
  const panel = page.locator('#start');
  await panel.getByRole('button', { name: 'Reset to factory state' }).click();
  await expect(panel.locator('.saved .question')).toContainText('firmware 5.1.9 has written to its disk');
  await page.evaluate(() => dispatchEvent(new Event('release')));
  await expect(page.locator('body')).toHaveAttribute('data-read', '1', COMES);
  await expect(panel.locator('.saved .question')).toBeVisible();
  // By keyboard: the question begins on the button that keeps it, and what was done has the focus after it.
  await expect(panel.getByRole('button', { name: 'Keep them' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  const done = panel.getByText('The printer with firmware 5.1.9 is as it came from the factory.');
  await expect(done).toBeVisible({ timeout: 15_000 });
  await expect(done).toBeFocused();
});

test('a link to a state is opened as before, without a choice', async ({ page }) => {
  const asked = await open(page, '#state=AAAA');
  const panel = page.locator('#start');
  await expect(panel.getByRole('heading', { name: 'A printer from a link' })).toBeVisible();
  await expect(panel).not.toContainText('Reading the link.');
  await page.waitForTimeout(500);
  await expect(card(page)).toBeHidden();
  expect(asked.parts).toBe(0);
});

for (const [name, take, reason] of [
  ['a feature', () => {
    const own = WebAssembly.validate;
    // No module with return_call, opcode 18, is valid.
    WebAssembly.validate = (b) => !new Uint8Array(b as ArrayBuffer).includes(18) && own(b);
  }, 'It lacks WebAssembly tail calls, which the emulator needs. A current Chrome, Edge or Firefox has it.'],
  ['memory', () => {
    WebAssembly.Memory = class { constructor() { throw new RangeError('could not allocate memory'); } } as unknown as typeof WebAssembly.Memory;
  }, 'The emulator needs 2 GB of memory in one piece, and the browser did not give it. Close other tabs'],
] as const) {
  test(`a browser that lacks ${name} is told in the choice, not by a dead button`, async ({ page }) => {
    await page.addInitScript(take);
    const asked = await open(page);
    await expect(card(page)).toContainText(`The real firmware cannot run in this browser. ${reason}`);
    await expect(card(page).getByRole('button')).toHaveText([/^Watch the simulated run/]);
    await real(page).click();
    await expect(page.locator('#start')).toContainText(reason);
    expect(asked.parts).toBe(0);
  });
}

test('a browser without WebGL 2 is told what helps, and is offered no dead button', async ({ page }) => {
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = () => null;
  });
  await page.goto(MACHINE.url);
  await expect(page.locator('#wait')).toHaveText(/^\s*This browser cannot start WebGL 2, which the 3D view needs\. Switch on hardware acceleration/);
  await expect(page.getByRole('button')).toHaveCount(0);
  await expect(page.locator('#source')).toBeHidden();
  await expect(page.getByRole('link', { name: /^Licences/ })).toBeVisible();
});

test('the names of the chapters are whole on every screen', async ({ page }) => {
  await page.goto(PICKER.url);
  // Labels and times of the recording that opens the page.
  await page.evaluate(async (module) => {
    const { TimeBar } = await import(module) as typeof import('../../web/src/ui/timebar.ts');
    const bar = new TimeBar(() => {});
    bar.set([['Power on', 0], ['Boot', 1.2], ['Menu', 32], ['Homing', 53], ['Heating', 71], ['Printing', 377], ['Last layer', 725], ['Done', 763]].map(([label, at]) => ({ label: String(label), at: Number(at) })), 769);
    const foot = Object.assign(document.createElement('footer'), { className: 'foot' });
    const transport = Object.assign(document.createElement('fieldset'), { className: 'row transport' });
    transport.append(bar.root, bar.time);
    foot.append(transport);
    document.body.replaceChildren(foot);
    await document.fonts.ready;
  }, `${PICKER.url}@fs${fileURLToPath(new URL('../../web/src/ui/timebar.ts', import.meta.url))}`);
  for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 600], [844, 390], [390, 844], [360, 640], [320, 568], [568, 320], [320, 256]] as const) {
    await page.setViewportSize({ width, height });
    const cut = await page.locator('.chapter').evaluateAll((all) => all.filter((e) => getComputedStyle(e).overflow !== 'visible' && e.scrollWidth > e.clientWidth).map((e) => e.textContent));
    expect(cut, `${width}x${height}`).toEqual([]);
  }
});

test('the question offers the simulated run when the recording does not load', async ({ page }) => {
  await page.goto(PICKER.url);
  await page.evaluate(async (module) => {
    const { Choice } = await import(module) as typeof import('../../web/src/ui/choice.ts');
    const choice = new Choice('recording', () => {});
    document.body.append(choice.root);
    choice.show('No.', () => {}, () => {}, () => {});
    Object.assign(window, { choice });
  }, `${PICKER.url}@fs${fileURLToPath(new URL('../../web/src/ui/choice.ts', import.meta.url))}`);
  const first = card(page).getByRole('button');
  await expect(first).toHaveText(/^Watch the recording/);
  await page.evaluate(() => (window as unknown as { choice: { plays: (what: 'simulated') => void } }).choice.plays('simulated'));
  await expect(first).toHaveText('Watch the simulated runThe printer moves as in a print. No firmware is running.');
});

test('a printer of an earlier release goes on with its own pack, beside a new one of the same firmware', async ({ page }) => {
  const names: string[] = [];
  page.on('request', (r) => { const m = /\/firmware\/([^/]+)\/recipe/.exec(r.url()); if (m) names.push(m[1]!); });
  // As a page before this release left it: without a note of the recipe.
  await withPrinter(page, { id: diskOf('5.2.0', true), note: { version: '5.2.0', forgeX: '1.4.2' } });
  await expect(mine(page)).toHaveText(/^Go on with your printer, firmware 5\.2\.0.*Forge-X 1\.4\.2/, { timeout: 60_000 });
  await real(page).click();
  const panel = page.locator('#start');
  const row = panel.locator('.disks > div');
  await expect(row).toHaveText(/firmware 5\.2\.0 has changes on its disk.*Forge-X 1\.4\.2.*earlier release of this page \(before\)/);
  await expect(row.getByRole('button', { name: 'Delete this printer' })).toBeVisible();
  await expect(panel).toContainText('This starts a new printer. The one that you have stays as it is');

  names.length = 0;
  await row.getByRole('button', { name: 'Start this printer' }).click();
  await expect(panel).toContainText('Downloading firmware 5.2.0', COMES);
  expect(names).toEqual([`5.2.0-${OLD.name}`]);
  await panel.getByRole('button', { name: 'Cancel' }).click();
  names.length = 0;
  await panel.getByRole('button', { name: /^Download .* and start$/ }).click();
  await expect(panel).toContainText('Downloading firmware 5.2.0', COMES);
  expect(names).toEqual([]);

  // The address of the firmware means the printer used last, whatever its pack.
  await page.goto('about:blank');
  names.length = 0;
  await page.goto(`${MACHINE.url}#run=5.2.0`);
  await expect(panel).toContainText('Downloading firmware 5.2.0', COMES);
  // The list of the firmware, which asks for that of the other version too, can come later.
  expect(names.filter((n) => n.startsWith('5.2.0-')).at(-1)).toBe(`5.2.0-${OLD.name}`);
});

for (const [name, answer] of [['comes slowly', 200], ['is an error', 500]] as const) {
  test(`a printer that is started before the list of firmware is there: the answer ${name}`, async ({ page }) => {
    // Its note names the pack, so the page offers it at once.
    const recipe = list.packs.find((p) => p.version === '5.1.9')!.recipe.sha256.slice(0, 12);
    await withPrinter(page, { id: PRINTER.id, note: { ...PRINTER.note, recipe } });
    // The list of its version waits, and is asked for again after an error.
    const come = Promise.withResolvers<void>();
    await page.route(/\/firmware\/5\.1\.9-\w+\/recipe\.json$/, async (route) => {
      await come.promise;
      await route.fulfill(answer === 200 ? { contentType: 'application/json', body: served('5.1.9', false) } : { status: answer, body: '' });
    });
    await page.reload();
    await real(page).click({ timeout: 60_000 });
    const panel = page.locator('#start');
    await panel.getByRole('button', { name: 'Start this printer' }).click(COMES);
    await expect(panel).toContainText('Looking for available firmware.');
    // The page has let go of the click and still waits.
    await page.waitForTimeout(500);
    await expect(panel).toContainText('Looking for available firmware.');
    come.resolve();
    if (answer === 200) {
      await expect(panel).toContainText('Downloading firmware 5.1.9', COMES);
      return;
    }
    // The page tries five times, for 15 s.
    await expect(panel.getByRole('alert').filter({ hasText: 'HTTP 500' })).toBeVisible(COMES);
    await expect(panel).not.toContainText('is not offered yet');
    await panel.getByRole('button', { name: /^Download \d+ MB and start$/ }).click();
    await expect(panel).toContainText('Downloading firmware 5.2.0', COMES);
  });
}

test('two printers of one firmware stand side by side, and one without its files is kept', async ({ page }) => {
  await withPrinter(page, { id: 'e'.repeat(64), note: { version: '5.2.0', recipe: 'e'.repeat(12) } },
    { id: diskOf('5.2.0', true), note: { version: '5.2.0', recipe: OLD.name } }, { id: diskOf('5.2.0'), note: { version: '5.2.0', forgeX: null } });
  await expect(card(page)).toBeVisible({ timeout: 60_000 });
  await real(page).click();
  const panel = page.locator('#start');
  const rows = panel.locator('.disks > div');
  await expect(rows).toHaveCount(3, COMES);
  await expect(rows.nth(0)).toHaveText(/It starts with them\./);
  await expect(rows.nth(1)).toContainText('earlier release of this page (before)');
  await expect(rows.nth(2)).toContainText('The disk stays in this browser until you delete it.');
  await expect(rows.nth(2).getByRole('button')).toHaveText(['Delete this printer']);
  await expect(panel).toContainText('Your printer with firmware 5.2.0 goes on with its disk as you left it.');

  // Deleting one leaves the others.
  await rows.nth(1).getByRole('button', { name: 'Delete this printer' }).click();
  await panel.getByRole('button', { name: 'Delete the printer' }).click();
  await expect(rows).toHaveCount(2);
  await expect(panel).toContainText('The printer with firmware 5.2.0 is deleted.');
  await expect(rows.nth(1)).toContainText('cannot start');
});

/** The file of a kept disk, in memory. */
function memoryFile(): SyncFile & { bytes(): Buffer } {
  let data = Buffer.alloc(0);
  const grow = (size: number) => { if (size > data.length) data = Buffer.concat([data, Buffer.alloc(size - data.length)]); };
  return {
    read: (into, { at }) => data.copy(into, 0, at),
    write(from, { at }) { grow(at + from.length); data.set(from, at); return from.length; },
    getSize: () => data.length,
    truncate: (size) => { grow(size); data = data.subarray(0, size); },
    flush() {},
    bytes: () => data,
  };
}

const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
const EMPTY = new Uint8Array();
const EMULATOR_FILES = {
  'qemu-system-arm.js': Buffer.from('export default () => Promise.reject(new Error("stand-in"));'),
  'qemu-system-arm.wasm': Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]),
  'eboard_iap_64k.bin': Buffer.alloc(65536),
} as const;

/** A printer with a state that was saved before the last write to its disk, as vm/stored-machine.ts leaves both. Returns the length of the index then and now. */
async function withRealState(page: Page): Promise<{ saved: number; now: number }> {
  const [data, index] = [memoryFile(), memoryFile()];
  const disk = new DiskChanges(data, index, 1 << 30);
  disk.write(0, new Uint8Array(4096).fill(1));
  const moment = disk.pin();
  disk.release(moment);
  for (let n = 0; n < 9; n++) {
    disk.write(8192 * n, new Uint8Array(4096).fill(2));
    disk.commit();
  }
  // The name of the state: the emulator, the disk and QEMU's arguments.
  const { args } = await ad5mMachine({
    disk: { kind: 'blob', blob: new Blob() }, eboardBoot: EMULATOR_FILES['eboard_iap_64k.bin'], startTime: new Date(0),
    boot: { kernel: EMPTY, dtb: EMPTY, logo: EMPTY, controllers: { mainboard: EMPTY, eboard: EMPTY }, forgeX: null, software: null, startedOnce: false, boot0: true },
  });
  const wasm = sha(EMULATOR_FILES['qemu-system-arm.wasm']);
  const name = (...parts: string[]) => sha([wasm, ...parts].join('\0')).slice(0, 24);
  await open(page);
  await page.evaluate(async ([id, key, note, ...files]) => {
    const root = await navigator.storage.getDirectory();
    const write = async (dir: string[], name: string, content: Blob) => {
      let d = root;
      for (const n of dir) d = await d.getDirectoryHandle(n, { create: true });
      await content.stream().pipeTo(await (await d.getFileHandle(name, { create: true })).createWritable());
    };
    const [data, index] = files.map((f) => new Blob([Uint8Array.from(atob(f!), (c) => c.charCodeAt(0))]));
    await write(['ad5m-disks', id!], 'data', data!);
    await write(['ad5m-disks', id!], 'index', index!);
    await write(['ad5m-disks', id!], 'note.json', new Blob(['{"version":"5.1.9","recipe":null,"forgeX":null}']));
    await write(['ad5m-vm'], `${key}-1.part`, await new Response(new Blob(['state']).stream().pipeThrough(new CompressionStream('gzip'))).blob());
    await write(['ad5m-vm'], `${key}-1.ok`, new Blob([note!]));
    // What the panel tells of the state stands in the note alone: the open page may still look, and one that finds no state clears localStorage.
  }, [PRINTER.id, name(PRINTER.id, ...args), JSON.stringify({ startTime: 1, disk: { id: PRINTER.id, moment }, history: [], direct: false, about: { version: '5.1.9', at: 1e12, own: 90, build: name(), recipe: null } }),
    ...[data, index].map((f) => f.bytes().toString('base64'))]);
  return { saved: moment.at, now: index.getSize() };
}

const indexSize = (page: Page) => page.evaluate(async (id) => {
  const disk = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks')).getDirectoryHandle(id);
  return (await (await disk.getFileHandle('index')).getFile()).size;
}, PRINTER.id);

/** Every file of a start comes, the package only after `go()`. The disk of the test has no kernel, so the start ends there. */
async function withFiles(page: Page): Promise<{ go(): void }> {
  const held = Promise.withResolvers<void>();
  const part = (data: Buffer, header: string | undefined) => {
    const [, from = '0', to = ''] = /^bytes=(\d+)-(\d*)$/.exec(header ?? '') ?? [];
    const [a, b] = [Number(from), Math.min(to === '' ? Infinity : Number(to), data.length - 1)];
    return { status: header ? 206 : 200, body: data.subarray(a, b + 1), headers: { 'access-control-allow-origin': '*', 'content-range': `bytes ${a}-${b}/${data.length}` } };
  };
  await page.route(`${REMOTE.url}archive/**`, async (route) => {
    await held.promise;
    await route.fulfill(part(pack('5.1.9'), route.request().headers()['range']));
  });
  await page.route(/\/base\.pack$/, (route) => route.fulfill(part(basePack, route.request().headers()['range'])));
  await page.route(/\/machine-0{12}\/[\w.-]+$/, (route) => {
    const file = new URL(route.request().url()).pathname.split('/').at(-1) as keyof typeof EMULATOR_FILES;
    return route.fulfill({ body: EMULATOR_FILES[file], contentType: file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream' });
  });
  return { go: held.resolve };
}

for (const [name, clicks, back] of [
  ['the saved state', ['Continue'], true],
  ['the printer', ['Start this printer'], false],
  ['the printer, after the saved state', ['Continue', 'Start this printer'], false],
] as const) {
  test(`what was chosen last starts: ${name}`, async ({ page }) => {
    const { saved, now } = await withRealState(page);
    const files = await withFiles(page);
    await page.reload();
    await expect(card(page)).toBeVisible({ timeout: 60_000 });
    await real(page).click();
    const panel = page.locator('#start');
    await expect(panel).toContainText('what was written or installed after it is lost', COMES);
    for (const text of clicks) {
      await panel.getByRole('button', { name: text, exact: true }).click();
      await expect(panel).toContainText('Downloading firmware 5.1.9', COMES);
    }
    files.go();
    await expect(panel.getByRole('heading', { name: 'The printer did not start' })).toBeVisible({ timeout: 40_000 });
    // Only the way back to the saved state gives up what the printer wrote after it.
    expect(await indexSize(page)).toBe(back ? saved + 16 : now);
  });
}

test('a saved state that was deleted meanwhile is not left without a word', async ({ page }) => {
  await withRealState(page);
  await withFiles(page);
  await page.reload();
  await expect(card(page)).toBeVisible({ timeout: 60_000 });
  await real(page).click();
  const panel = page.locator('#start');
  const go = panel.getByRole('button', { name: 'Continue', exact: true });
  await expect(go).toBeVisible({ timeout: 60_000 });
  // The page has asked for the state up to three times by now, and one that is deleted under a read cannot be told. Behind them in the queue of the lock.
  await page.evaluate(async () => {
    await navigator.storage.getDirectory();
    await navigator.locks.request('ad5m-vm-store', () => {});
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Storage.clearDataForOrigin', { origin: new URL(MACHINE.url).origin, storageTypes: 'all' });
  await go.click();
  await expect(panel).toContainText('The saved state is no longer here.');
  await expect(go).toBeHidden();
  await expect(panel.getByRole('button', { name: 'Delete the saved state' })).toBeHidden();
  await expect(panel.getByRole('button', { name: /^Download \d+ MB and start$/ })).toBeVisible();
});

test('the panel shows what another tab has left when the visitor comes back to it', async ({ page, context }) => {
  await open(page);
  await withFiles(page);
  await real(page).click();
  const panel = page.locator('#start');
  await expect(panel.getByRole('button', { name: /^Download \d+ MB and start$/ })).toBeVisible({ timeout: 20_000 });
  await expect(panel.getByRole('heading', { name: 'Your printers' })).toBeHidden();
  const other = await context.newPage();
  await withRealState(other);
  await other.close();
  // Chromium without a window never hides a tab.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(panel.getByRole('button', { name: 'Start this printer' })).toBeVisible(COMES);
  await expect(panel.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
});

test('a printer that runs in another tab is not downloaded for', async ({ page, context }) => {
  await withRealState(page);
  await withFiles(page);
  let parts = 0;
  page.on('request', (r) => { if (r.url().startsWith(REMOTE.url)) parts++; });
  const other = await context.newPage();
  await other.goto(`${MACHINE.url}licences.html`);
  await other.evaluate((id) => new Promise<void>((held) => {
    void navigator.locks.request(`ad5m-disk-${id}`, () => { held(); return new Promise(() => {}); });
  }), PRINTER.id);
  await page.reload();
  await expect(mine(page)).toHaveText(/^Go on with your printer/, { timeout: 60_000 });
  await mine(page).click();
  const panel = page.locator('#start');
  const said = 'This printer already runs in another tab of this browser.';
  await expect(panel.getByRole('status').filter({ hasText: said })).toBeVisible();
  await panel.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(panel.locator('section', { hasText: 'Continue where you stopped' })).toContainText(said);
  await expect(panel.getByRole('button', { name: /^Download \d+ MB and start$/ })).toBeVisible();
  expect(parts).toBe(0);
  // Whoever deletes it here needs no word about it.
  await panel.getByRole('button', { name: 'Delete the saved state' }).click();
  await expect(panel.getByRole('heading', { name: 'Continue where you stopped' })).toBeHidden();
  // Once that tab is closed it starts.
  await other.close();
  // The browser frees the lock of a closed tab a moment later.
  await page.evaluate((id) => navigator.locks.request(`ad5m-disk-${id}`, () => {}), PRINTER.id);
  await panel.getByRole('button', { name: 'Start this printer' }).click();
  await expect(panel).toContainText('Downloading firmware 5.1.9', COMES);
});

for (const where of ['the card', 'the panel'] as const) {
  test(`a saved state does not take the disk back unasked after another tab has used it: ${where}`, async ({ page }) => {
    const { saved, now } = await withRealState(page);
    const files = await withFiles(page);
    // `press` is clicked at once after the write: the panel reads the disk when it opens, and must not tell of it before.
    const disk = (bytes: number | null, all: number[] = [], press: ElementHandle<Node> | null = null) => page.evaluate(async ([id, size, content, button]) => {
      const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks')).getDirectoryHandle(id);
      const file = await dir.getFileHandle('index');
      const old = [...new Uint8Array(await (await file.getFile()).arrayBuffer())];
      const out = await file.createWritable();
      await out.write(new Uint8Array(size === null ? content : old.slice(0, size)));
      await out.close();
      if (button) (button as HTMLElement).click();
      return old;
    }, [PRINTER.id, bytes, all, press] as const);
    // Nothing was written after the save when this page looks.
    const all = await disk(saved + 16);
    await page.reload();
    await expect(mine(page)).toHaveText(/^Go on where you stopped/, { timeout: 60_000 });
    const panel = page.locator('#start');
    if (where === 'the panel') await real(page).click();
    const go = where === 'the panel' ? panel.getByRole('button', { name: 'Continue', exact: true }) : mine(page);
    await expect(go).toBeVisible();
    // Then the printer goes on in another tab, which is closed again.
    await disk(null, all, await go.elementHandle());
    files.go();
    await expect(panel).toContainText('what was written or installed after it is lost', { timeout: 20_000 });
    expect(await indexSize(page)).toBe(now);
    // Whoever has read that can still do it.
    await panel.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(panel.getByRole('heading', { name: 'The printer did not start' })).toBeVisible({ timeout: 40_000 });
    expect(await indexSize(page)).toBe(saved + 16);
  });
}

test('what was chosen last starts: the own printer, after that of a link', async ({ page }) => {
  await withPrinter(page);
  const files = await withFiles(page);
  await page.goto('about:blank');
  await page.goto(MACHINE.url + await encodeLink({
    machine: '0'.repeat(12), recipe: list.packs.find((p) => p.version === '5.1.9')!.recipe.sha256.slice(0, 12), version: '5.1.9',
    startTime: 1e12, inputs: [], until: 5_000_000n, digest: 'a'.repeat(64), filament: '#ffffff', direct: true,
  }));
  const panel = page.locator('#start');
  await panel.getByRole('button', { name: 'Open this printer' }).click({ timeout: 60_000 });
  await expect(panel).toContainText('Downloading firmware 5.1.9', COMES);
  await panel.getByRole('button', { name: 'Start this printer' }).click();
  await expect(panel).toContainText('Downloading firmware 5.1.9', COMES);
  files.go();
  await expect(panel.getByRole('heading', { name: 'The printer did not start' })).toBeVisible({ timeout: 40_000 });
  await expect(panel.getByRole('button', { name: /again$/ })).toHaveText('Start firmware 5.1.9 again');
});

test('a printer that is being started is not offered for a reset', async ({ page }) => {
  await withPrinter(page);
  const files = await withFiles(page);
  // The start stands still where it reads its disk.
  await page.addInitScript(() => {
    const own = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (m: { type?: string }, more?: StructuredSerializeOptions | Transferable[]) {
      if (m.type !== 'boot') own.call(this, m, more as StructuredSerializeOptions);
    };
  });
  await page.reload();
  await expect(card(page)).toBeVisible({ timeout: 60_000 });
  await real(page).click();
  const panel = page.locator('#start');
  const reset = panel.getByRole('button', { name: 'Reset to factory state' });
  await expect(reset).toBeVisible();
  await panel.getByRole('button', { name: 'Start this printer' }).click();
  files.go();
  await expect(panel).toContainText('Reading the disk', { timeout: 40_000 });
  await expect(panel).toContainText('The printer with firmware 5.1.9 has changes on its disk');
  await expect(reset).toBeHidden();
});

/** Every file of the disk of PRINTER, or null if there is no such disk. */
const diskFiles = (page: Page) => page.evaluate(async (id) => {
  try {
    const disk = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks')).getDirectoryHandle(id);
    const read = async (name: string) => [name, [...new Uint8Array(await (await (await disk.getFileHandle(name)).getFile()).arrayBuffer())].join(' ')];
    return Object.fromEntries(await Promise.all(['data', 'index', 'note.json'].map(read))) as Record<string, string>;
  } catch {
    return null;
  }
}, PRINTER.id);

test('a printer of a newer version of the page does not start, stays as it is, and makes room for a new one only on request', async ({ page }) => {
  await withPrinter(page, { id: PRINTER.id, note: { ...PRINTER.note, emmc: 'hs400', later: 1 } });
  const before = await diskFiles(page);
  expect(before).not.toBeNull();
  const files = await withFiles(page);
  files.go();
  await page.goto('about:blank');
  // The address asks for this firmware, which would be the kept printer.
  const names: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/base.pack')) names.push(r.url()); });
  await page.goto(`${MACHINE.url}#run=5.1.9`);
  const panel = page.locator('#start');
  const row = panel.locator('.disks > div');
  await expect(row).toContainText('It cannot start: it was made with a newer version of this page. Reload the page to get that version.', { timeout: 60_000 });
  await expect(row.getByRole('button')).toHaveText(['Delete this printer']);
  await panel.getByLabel('Version').selectOption('5.1.9');
  await expect(panel).toContainText('none takes its place before you delete it');
  expect(names).toEqual([]);

  // Who starts that firmware all the same is told why it does not.
  const start = panel.getByRole('button', { name: /^(Download|Start).* start$|^Start firmware/ });
  await start.click();
  await expect(panel.getByRole('heading', { name: 'The printer did not start' })).toBeVisible({ timeout: 40_000 });
  await expect(panel).toContainText('This printer was made with a newer version of this page and cannot start here. Its disk stays as it is. Reload the page to get that version.');
  expect(await diskFiles(page)).toEqual(before);

  // Deleted only after the question.
  await row.getByRole('button', { name: 'Delete this printer' }).click();
  await expect(panel).toContainText('This cannot be undone.');
  await panel.getByRole('button', { name: 'Keep it' }).click();
  expect(await diskFiles(page)).toEqual(before);
  await row.getByRole('button', { name: 'Delete this printer' }).click();
  await panel.getByRole('button', { name: 'Delete the printer' }).click();
  await expect(panel).toContainText('The printer with firmware 5.1.9 is deleted.');
  expect(await diskFiles(page)).toBeNull();

  // A new one takes its place: the start gets as far as its disk, which has no kernel here.
  await panel.getByRole('button', { name: 'Start firmware 5.1.9 again' }).click();
  await expect(panel).not.toContainText('newer version of this page');
  await expect(panel.getByRole('heading', { name: 'The printer did not start' })).toBeVisible({ timeout: 40_000 });
  await expect(panel).not.toContainText('newer version of this page');
});

test('a G-code file can be chosen from the card', async ({ page }) => {
  await open(page);
  const choose = async (name: string) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), card(page).getByRole('button', { name: 'Print a G-code file' }).click()]);
    await chooser.setFiles({ name, mimeType: '', buffer: Buffer.from('G28') });
  };
  // One that is refused leaves the card where it is.
  await choose('cube.stl');
  await expect(page.getByRole('list', { name: 'Faults and notes' })).toContainText('cube.stl is a model');
  await expect(card(page)).toBeVisible();
  await choose('cube.gcode');
  await expect(card(page)).toBeHidden();
  await expect(page.locator('#start')).toContainText('On the stick: cube.gcode.');
});

test('a ready-made stick: what does not come is said, and a wrong file is refused', async ({ page }) => {
  await page.route('https://raw.githubusercontent.com/**', (route) => route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' }));
  await open(page);
  await real(page).click();
  const ready = page.locator('#start').getByRole('group', { name: 'Ready-made sticks' });
  await ready.getByRole('button', { name: 'Official 5.2.0' }).click();
  await expect(ready).toContainText('HTTP 404', { timeout: 20_000 });
  await expect(ready.getByRole('button', { name: 'Try again' })).toBeVisible();
  // The press starts the browser's download, and this page stays.
  await page.context().route('https://github.com/**', (route) => route.fulfill({ headers: { 'Content-Disposition': 'attachment' }, contentType: 'application/octet-stream', body: 'x' }));
  const asked = page.context().waitForEvent('request', (r) => r.url().endsWith('/Adventurer5MPro-ForgeX-1.4.2.tgz'));
  await ready.getByRole('button', { name: /^Forge-X/ }).click();
  await asked;
  await expect(ready).toContainText('When it is done, choose the file here.');
  await expect(ready.getByRole('link', { name: 'Download again' })).toHaveAttribute('href', /^https:\/\/github\.com\/DrA1ex\/ff5m\/releases\/download\/.*Adventurer5MPro-ForgeX-[\d.]+\.tgz$/);
  const chooser = page.waitForEvent('filechooser');
  await ready.getByRole('button', { name: 'Choose the downloaded file' }).click();
  await (await chooser).setFiles({ name: 'Adventurer5MPro-ForgeX-1.4.2.tgz', mimeType: 'application/gzip', buffer: Buffer.from('short') });
  await expect(ready).toContainText('it has 5 bytes, the package has 76,115,456');
  await ready.getByRole('button', { name: 'Cancel' }).click();
  await expect(ready.getByRole('link', { name: 'Download again' })).toBeHidden();
  await expect(page.locator('#start')).toContainText('The stick is empty.');
});

test('a G-code file waits on the stick and leads to the start of the real firmware', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  const print = page.locator('#extra').getByRole('button', { name: 'Print a G-code file' });
  const choose = async (name: string, text: string) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), print.click()]);
    await chooser.setFiles({ name, mimeType: '', buffer: Buffer.from(text) });
  };
  const notes = page.getByRole('list', { name: 'Faults and notes' });
  await choose('cube.stl', 'solid');
  await expect(page.locator('#extra')).toContainText('cube.stl is a model, not G-code. Slice it first, for example with OrcaSlicer.');
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await expect(notes).toContainText('cube.stl is a model');
  await notes.getByRole('button', { name: 'Close this note' }).click();
  await expect(notes).toBeHidden();
  await expect(page.locator('#start')).toBeHidden();

  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await choose('cube.gcode', 'G28\n; printer_model = Other One\n');
  const panel = page.locator('#start');
  await expect(panel.getByRole('heading', { name: 'Start the real firmware' })).toBeVisible();
  await expect(panel).toContainText('On the stick: cube.gcode.');
  await expect(panel.getByRole('button', { name: 'USB stick in' })).toHaveAttribute('aria-pressed', 'true');
  await expect(panel).toContainText('cube.gcode was sliced for Other One, not for the Adventurer 5M Pro.');

  // The same by a drop anywhere on the page.
  await page.keyboard.press('Escape');
  await expect(notes).toContainText('cube.gcode is on the stick. Start the real firmware to print.');
  const list = await page.evaluateHandle(() => {
    const d = new DataTransfer();
    d.items.add(new File(['G28'], 'dropped.gx'));
    return d;
  });
  await page.locator('#view').dispatchEvent('drop', { dataTransfer: list });
  await expect(panel).toContainText('dropped.gx');
  await expect(panel).toBeVisible();
});

/** The example prints where they show now. */
const examples = (page: Page) => page.getByRole('group', { name: 'Example prints' }).filter({ visible: true });

test('an example goes onto the stick with one press and leads to the start of the real firmware', async ({ page }) => {
  await open(page);
  const way = card(page).getByRole('button', { name: 'Print an example' });
  await way.press('Enter');
  await expect(examples(page).getByRole('button')).toHaveCount(EXAMPLES.length);
  await expect(examples(page).getByRole('button').first()).toBeFocused();
  await expect(card(page).getByRole('button', { name: /^Watch/ })).toBeHidden();
  // The way back leads to where it began.
  await card(page).getByRole('button', { name: 'Back' }).press('Enter');
  await expect(examples(page)).toHaveCount(0);
  await expect(way).toBeFocused();

  await way.press('Enter');
  await page.keyboard.press('Enter');
  const panel = page.locator('#start');
  // The way of a file to the stick has several steps, and each can wait for a frame: see drawn(). What shows its end is waited for, then read.
  await panel.getByRole('heading', { name: 'Start the real firmware' }).waitFor();
  await expect(card(page)).toBeHidden();
  expect(await panel.textContent()).toContain('On the stick: Snowflake-example.gcode.');
  await expect(panel.getByRole('button', { name: 'USB stick in' })).toHaveAttribute('aria-pressed', 'true');

  // The panel has them too, folded, and folds them again when one is on the stick.
  const toggle = panel.getByRole('button', { name: 'Print an example' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await examples(page).getByRole('button', { name: /^Cube 9\smin/ }).click();
  await panel.getByRole('button', { name: 'Print an example', expanded: false }).waitFor();
  expect(await panel.textContent()).toContain('On the stick: Cube-example.gcode, Snowflake-example.gcode.');
  await page.keyboard.press('Escape');
  await page.getByRole('list', { name: 'Faults and notes' }).filter({ hasText: 'Start the real firmware to print.' }).waitFor();

  // So does the tab with the files. The one that is there already takes its own place.
  await page.getByRole('button', { name: 'Instruments' }).click();
  await page.getByRole('tab', { name: 'USB stick' }).click();
  await page.locator('#dock').getByRole('button', { name: 'Print an example' }).click();
  await examples(page).getByRole('button', { name: /^Snowflake/ }).click();
  await panel.waitFor();
  await page.locator('#dock').getByRole('button', { name: 'Print an example', expanded: false }).waitFor();
  await expect(page.locator('#dock').getByRole('row', { name: /Snowflake-example\.gcode/ })).toHaveCount(1);
  await expect(page.locator('#dock').getByRole('row', { name: /Cube-example\.gcode/ })).toHaveCount(1);
});

test('an example that does not come says so in its place, and the next press tries again', async ({ page }) => {
  await open(page);
  let there = false;
  await page.route(/Snowflake\.gcode[^/]*\.gzip$/, (route) => (there ? route.continue() : route.fulfill({ status: 404, body: '' })));
  await card(page).getByRole('button', { name: 'Print an example' }).click();
  const one = examples(page).getByRole('button', { name: /^Snowflake/ });
  await one.click();
  await expect(one).toContainText('Press to try again.', { timeout: 20_000 });
  await expect(page.locator('#start')).toBeHidden();
  there = true;
  await one.click();
  await expect(page.locator('#start')).toContainText('On the stick: Snowflake-example.gcode.');
});

for (const [width, height, beside] of [[320, 568, false], [844, 390, false], [1366, 768, true]] as const) {
  test(`the start panel says first which example waits, where it covers the note: ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page);
    await card(page).getByRole('button', { name: 'Print an example' }).click();
    await examples(page).getByRole('button', { name: /^Snowflake/ }).click();
    const [panel, words] = [page.locator('#start'), 'Snowflake-example.gcode is on the stick. Start the real firmware to print.'];
    const [line, note] = [panel.getByText(words), page.getByRole('list', { name: 'Faults and notes' }).getByText(words)];
    await (beside ? note : line).waitFor();
    await expect(beside ? line : note).toBeHidden();
    await expect(beside ? note : line).toBeInViewport({ ratio: 1 });
    await expect(panel.getByRole('heading', { name: 'Start the real firmware' })).toBeInViewport({ ratio: 1 });
  });
}

test('a file that finds no room says so on every phone, also where the opening card covers the note', async ({ page }) => {
  await page.addInitScript(() => {
    FileSystemFileHandle.prototype.createWritable = () => Promise.reject(new DOMException('', 'QuotaExceededError'));
  });
  // Lower than a phone: without a recording the page has more room than the public one.
  await page.setViewportSize({ width: 320, height: 500 });
  await open(page);
  const chosen = page.waitForEvent('filechooser');
  await card(page).getByRole('button', { name: 'Print a G-code file' }).click();
  await (await chosen).setFiles({ name: 'own.gcode', mimeType: 'text/plain', buffer: Buffer.from('G28\nG1 X1 Y1 E1\n') });
  const [line, note] = [card(page), page.getByRole('list', { name: 'Faults and notes' })].map((e) => e.getByText('This browser has no room for that.'));
  for (const [width, height, covered] of [[320, 500, true], [568, 320, true], [375, 667, false], [667, 375, false]] as const) {
    await page.setViewportSize({ width, height });
    await expect(line!).toBeVisible({ visible: covered });
    await expect(covered ? line! : note!).toBeInViewport({ ratio: 1 });
  }
});

test('an example that the browser cannot store says why in its place, a file of the visitor in a note', async ({ page }) => {
  await page.addInitScript(() => {
    FileSystemFileHandle.prototype.createWritable = () => Promise.reject(new DOMException('', 'QuotaExceededError'));
  });
  await open(page);
  const chosen = page.waitForEvent('filechooser');
  await card(page).getByRole('button', { name: 'Print a G-code file' }).click();
  await (await chosen).setFiles({ name: 'own.gcode', mimeType: 'text/plain', buffer: Buffer.from('G28\nG1 X1 Y1 E1\n') });
  await expect(page.getByRole('list', { name: 'Faults and notes' })).toContainText(/room|space/);
  await card(page).getByRole('button', { name: 'Print an example' }).click();
  const one = examples(page).getByRole('button', { name: /^Snowflake/ });
  await one.click();
  await expect(one).toContainText(/(room|space).*Press to try again\./);
});

test('the example prints are whole and in reach on every screen', async ({ page }) => {
  await open(page);
  await card(page).getByRole('button', { name: 'Print an example' }).click();
  for (const [width, height] of [[1920, 1080], [1366, 768], [844, 390], [390, 844], [320, 568]] as const) {
    await page.setViewportSize({ width, height });
    const at = `${width}x${height}`;
    await expect.poll(async () => {
      const [view, box] = [(await page.locator('#view').boundingBox())!, (await card(page).boundingBox())!];
      return box.x >= view.x && box.y >= view.y && box.x + box.width <= view.x + view.width && box.y + box.height <= view.y + view.height;
    }, { ...COMES, message: at }).toBe(true);
    for (const one of [examples(page).getByRole('button').last(), examples(page).getByRole('button').first()]) await one.click({ trial: true });
    await card(page).getByRole('button', { name: 'Back' }).click({ trial: true });
    expect(await page.locator('.choice, .choice .example, .choice .example span').evaluateAll((all) => all.filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map((e) => e.className)), at).toEqual([]);
    // Each picture has come, and has enough points for a sharp screen.
    await expect.poll(() => examples(page).locator('img').evaluateAll((all) => all.filter((i) => (i as HTMLImageElement).naturalWidth < 2 * i.clientWidth || i.clientWidth === 0).length), at).toBe(0);
  }
});

test('a file to print brings the display of a printer that runs, with no panel over it', async ({ page }) => {
  await open(page);
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const { twin } = window as unknown as { twin: { makeFallback(): object; attachLive(live: object): void } };
    const nothing = async () => {};
    Object.defineProperty(twin, 'usb', { value: { plugUsb: nothing, unplugUsb: nothing, keepsUsb: false, canRestart: false, send() {} } });
    twin.attachLive(twin.makeFallback());
  });
  await expect(real(page)).toHaveAttribute('aria-pressed', 'true');
  await real(page).click();
  const panel = page.locator('#start');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), panel.getByRole('button', { name: 'Print a G-code file' }).click()]);
  await chooser.setFiles({ name: 'cube.gcode', mimeType: '', buffer: Buffer.from('G28') });
  await expect(page.getByRole('button', { name: 'Display', exact: true })).toHaveAttribute('aria-pressed', 'true', COMES);
  await expect(panel).toBeHidden();
  await expect(page.locator('body')).not.toBeFocused();
});

test('a link in the address does not switch off a printer that runs before a yes', async ({ page }) => {
  const LINK = '#state=AAAA';
  await open(page);
  await page.keyboard.press('Escape');
  // The demo in the place of the emulator.
  await page.evaluate(() => {
    const { twin } = window as unknown as { twin: { makeFallback(): object; attachLive(live: object): void } };
    twin.attachLive(twin.makeFallback());
    Object.assign(window, { same: true });
  });
  await expect(real(page)).toHaveAttribute('aria-pressed', 'true');
  const follow = () => page.evaluate((hash) => { location.hash = hash; }, LINK);
  const same = () => page.evaluate(() => 'same' in window);
  const question = page.getByText('The address now holds a link to another printer.');

  await follow();
  await expect(question).toBeVisible();
  await expect(page.getByRole('button', { name: 'Keep it running' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(question).toBeHidden();
  expect(new URL(page.url()).hash).toBe('');
  expect(await same()).toBe(true);

  // The browser asks before a reload, and not after the page has.
  const asked: string[] = [];
  page.on('dialog', (d) => { asked.push(d.type()); void d.dismiss(); });
  await page.reload({ timeout: 3000 }).catch(() => {});
  expect(asked).toEqual(['beforeunload']);
  expect(await same()).toBe(true);

  await follow();
  await expect(question).toBeVisible();
  await page.getByRole('button', { name: 'Open the link' }).click();
  await expect.poll(() => same().catch(() => true), { timeout: 60_000 }).toBe(false);
  expect(new URL(page.url()).hash).toBe(LINK);
  expect(asked).toHaveLength(1);
});

test('a page that cannot start says so', async ({ browser, page }) => {
  const wait = page.locator('#wait');
  // The site has changed and this page is the browser's old copy.
  await page.route(/\/assets\/index-[^/]*\.js$/, (r) => r.fulfill({ status: 404, body: '' }));
  await page.goto(MACHINE.url);
  await expect(wait).toHaveText('The page did not load completely. Reload it.');
  await expect(wait.getByRole('progressbar')).toBeHidden();
  await page.unroute(/\/assets\/index-[^/]*\.js$/);

  let asked = 0;
  await page.route(/\.glb$/, (r) => { asked++; return r.fulfill({ status: 404, body: '' }); });
  await page.reload();
  await expect(wait).toHaveText('The printer model did not load. Check the connection and reload the page.', { timeout: 60_000 });
  expect(asked).toBe(1);

  const plain = await browser.newContext({ javaScriptEnabled: false });
  const still = await plain.newPage();
  await still.goto(MACHINE.url);
  // Text locators pass over a noscript.
  await expect(still.locator('#wait noscript p')).toBeVisible();
  await expect(still.locator('#wait-text')).toBeHidden();
  await plain.close();
});

test('a file of the printer model that fails once comes by itself', async ({ page }) => {
  const asked = new Map<string, number>();
  await page.route(/\/assets\/(printer-[^/]*\.glb|ao-[^/]*\.png)$/, (r) => {
    const { pathname } = new URL(r.request().url());
    const n = (asked.get(pathname) ?? 0) + 1;
    asked.set(pathname, n);
    if (n > 1) return r.continue();
    return asked.size % 2 ? r.fulfill({ status: 503, body: '' }) : r.abort('connectionreset');
  });
  await page.goto(MACHINE.url);
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  expect([...asked.values()]).toEqual(Array(7).fill(2));
});

test('the page starts without the fonts of the display', async ({ page }) => {
  await page.route(/\/b612-[^/]*$/, (r) => r.abort('connectionreset'));
  await page.goto(MACHINE.url);
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
});

test('a page without its layout says so and goes on saying it', async ({ page }) => {
  await page.route(/\/assets\/[^/]*\.css$/, (r) => r.fulfill({ status: 404, body: '' }));
  await page.goto(MACHINE.url);
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  const said = page.getByRole('alert').filter({ hasText: 'The page did not load completely. Reload it.' });
  await expect(said).toHaveCount(1);
  // On top of whatever the page has become, at its start and further down.
  const onTop = () => said.evaluate((e) => {
    const b = e.getBoundingClientRect();
    return b.top >= 0 && b.bottom <= innerHeight && b.width > 100 && document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) === e;
  });
  expect(await onTop()).toBe(true);
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  expect(await onTop()).toBe(true);
});

test('"Power" without a printer opens the start panel, and Escape closes it', async ({ page }) => {
  await open(page);
  await card(page).getByRole('button', { name: /^Watch/ }).click();
  const panel = page.locator('#start');
  await page.locator('#dock-toggle').click();
  await page.getByRole('tab', { name: 'Display' }).click();
  for (const where of ['#tools', '#dock']) {
    // A click counts as held for 0.3 s, and one within that time is no new press.
    await expect(async () => {
      await page.locator(where).getByRole('button', { name: 'Power', exact: true }).click({ timeout: 2000 });
      await expect(panel).toBeVisible({ timeout: 400 });
    }).toPass({ timeout: 20_000 });
    await expect(panel.getByRole('button', { name: 'Close' })).toBeFocused(COMES);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(page.locator('#dock')).toBeVisible();
  }
});

test('an emulator that stands is told over the picture on every screen, with a button for a new start', async ({ page }) => {
  await open(page);
  await page.keyboard.press('Escape');
  /** As the page sees a machine whose emulator stands. */
  const stand = (stands: 'start' | 'run' | null) => page.evaluate((stands) => {
    const { machine } = window as unknown as { machine: { onChange(): void } };
    const steps = ['The kernel runs', 'The printer is ready'].map((name) => ({ name, at: null }));
    const disk = { id: 'x', recipe: 'r', stores: true, shared: false, startedOnce: true, forgeX: null, software: null, bytes: 1, full: false, onChange: null };
    Object.defineProperty(machine, 'disk', { configurable: true, value: disk });
    Object.assign(machine, { progress: () => ({ doing: 'Starting the emulator', trouble: null, waited: 70, steps, own: null, shown: false, still: null, installs: false, direct: true, forgeX: false, done: false, restored: null, off: false, ended: null, stands }) });
    machine.onChange();
  }, stands);
  const notice = page.getByRole('alert').filter({ hasText: 'The emulator stands still' });
  const go = notice.getByRole('button', { name: 'Start again' });
  for (const [width, height] of [[1920, 1080], [1366, 768], [320, 568]] as const) {
    await page.setViewportSize({ width, height });
    for (const panel of [false, true]) {
      if (await page.locator('#start').isVisible() !== panel) await (panel ? real(page).click() : page.keyboard.press('Escape'));
      await stand('run');
      await expect(notice).toContainText('what it was doing, for example a print, is lost. Its disk stays in this browser');
      const lies = await notice.evaluate((e) => {
        const [b, view] = [e.getBoundingClientRect(), document.querySelector('#view')!.getBoundingClientRect()];
        const inside = (r: DOMRect) => r.left >= view.left && r.right <= view.right && r.top >= view.top && r.bottom <= Math.min(view.bottom, innerHeight);
        const button = e.querySelector('button')!;
        const at = button.getBoundingClientRect();
        // The first and the last line, and the button, are on top.
        const free = [[b.left + b.width / 2, b.top + 3], [b.left + b.width / 2, b.bottom - 3], [at.left + at.width / 2, at.top + at.height / 2]]
          .every(([x, y]) => e.contains(document.elementFromPoint(x!, y!)));
        return { inside: inside(b) && inside(at), whole: e.scrollHeight <= e.clientHeight && e.scrollWidth <= e.clientWidth, free };
      });
      expect(lies, `${width}x${height}, panel ${panel}`).toEqual({ inside: true, whole: true, free: true });
      await expect(real(page)).toHaveText(/^Real firmware stands still/);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${width}-${panel ? 'panel' : 'picture'}.png` });
      // It goes on by itself.
      await stand(null);
      await expect(notice).toBeHidden();
    }
  }
  await stand('start');
  await go.focus();
  await page.evaluate(() => Object.assign(window, { same: true }));
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => 'same' in window).catch(() => true), { timeout: 60_000 }).toBe(false);
  await expect(page.locator('#start')).toBeVisible({ timeout: 60_000 });
});

for (const [name, later] of [['goes on by itself', false], ['waits for the visitor, if the printer ran since', true]] as const) {
  test(`after an emulator that stood, the saved printer ${name}`, async ({ page }) => {
    const { saved, now } = await withRealState(page);
    const files = await withFiles(page);
    if (!later) await page.evaluate(async ([id, size]) => {
      const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks')).getDirectoryHandle(id);
      const out = await (await dir.getFileHandle('index')).createWritable({ keepExistingData: true });
      await out.truncate(size);
      await out.close();
    }, [PRINTER.id, saved + 16] as const);
    await page.evaluate(() => history.replaceState({ choose: true, resume: true }, ''));
    await page.reload();
    const panel = page.locator('#start');
    if (later) {
      await expect(panel).toContainText('what was written or installed after it is lost', { timeout: 60_000 });
      await expect(panel).not.toContainText('Downloading');
      expect(await indexSize(page)).toBe(now);
    } else {
      await expect(panel).toContainText('Downloading firmware 5.1.9', { timeout: 60_000 });
    }
    files.go();
  });
}
