// The firmware source picker against the servers of vite.config.ts.
// SPDX-License-Identifier: GPL-2.0-or-later

import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { SECTOR, SMALL, SMALL_DISK, small } from '../../../web/src/disk/test-image';
import { PICKER } from '../run.ts';
import { baseRaw, pack } from './fixtures.ts';
import type { PickerTestHooks } from './harness';

type Hooked = Window & { hooks: PickerTestHooks };

async function open(page: Page, name = 'ok', more = ''): Promise<void> {
  await page.goto(`${PICKER.url}?case=${name}${more}`);
  await expect(page.getByRole('heading', { name: 'Start the real firmware' })).toBeVisible();
}
const read = (page: Page, offset: number, length: number) =>
  page.evaluate(([o, n]) => (window as unknown as Hooked).hooks.read(o, n), [offset, length] as const);
const handed = (page: Page) => page.evaluate(() => (window as unknown as Hooked).hooks.disks.length);
const stored = (page: Page) => page.evaluate(async () => {
  const names: string[] = [];
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('own-image', { create: true });
  for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
  return names.length;
});
const start = (page: Page) => page.getByRole('button', { name: /^Download \d+ MB and start$/ });
const choose = (page: Page, way: string) => page.getByRole('radio', { name: way, exact: true }).check();
/** Written to disk: passing megabytes through the browser protocol takes many seconds. */
function file(name: string, data: Buffer): string {
  const path = test.info().outputPath(name);
  writeFileSync(path, data);
  return path;
}
const lost = 'What the printer writes to its disk is kept in this browser.';
const stopped = (page: Page) => page.getByRole('button', { name: 'Stop and choose another firmware' });

async function giveImage(page: Page, name: string, data: Buffer): Promise<void> {
  await choose(page, 'Image of your own printer');
  await page.getByLabel('eMMC image').setInputFiles(file(name, data));
}

test('official firmware: FlashForge refuses, the archive delivers, no error shows', async ({ page }) => {
  await open(page);
  const preflights: string[] = [];
  page.on('request', (r) => { if (r.method() !== 'GET') preflights.push(r.url()); });
  await start(page).click();
  await expect(page.getByText('Firmware 5.2.0 is ready.', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/came from a public firmware archive on GitHub, and every part matches/)).toContainText(lost);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(preflights).toEqual([]);
  const bytes = await read(page, 0, 20 * SECTOR);
  expect(Buffer.from(bytes)).toEqual(Buffer.concat([baseRaw, pack('5.2.0').subarray(1_048_000, 1_048_000 + 8 * SECTOR), Buffer.alloc(10 * SECTOR)]));
});

test('the line above the button tells what a start loads beside the package', async ({ page }) => {
  const line = page.locator('.sp-quiet:visible').first();
  await open(page);
  await expect(line).toHaveText("The page fetches FlashForge's update package and checks it. Up to 6 MB more come from this site: open software and the emulator.");
  await keep(page).check();
  await start(page).click();
  await ready(page);
  await open(page);
  await expect(page.getByRole('button', { name: 'Start with firmware 5.2.0' })).toBeVisible();
  await expect(line).toHaveText('The page checks the stored update package. Up to 6 MB more come from this site: open software and the emulator.');
  await page.getByLabel('Version').selectOption('5.1.9');
  await expect(line).toHaveText(/^The page fetches FlashForge's update package and checks it\./);
  // The page of tools/local.ts.
  await open(page, 'own');
  await expect(line).toHaveText(/^FlashForge's update package, .* all come from this computer, not from the internet\.$/);
});

test('only one of several versions is called the newest', async ({ page }) => {
  await open(page);
  await expect(page.getByLabel('Version').locator('option')).toHaveText(['5.2.0, newest', '5.1.9']);
  await open(page, 'ok', '&one');
  await expect(page.getByText('Version 5.1.9', { exact: true })).toBeVisible();
  await expect(page.locator('.source-picker select')).toHaveCount(0);
  await expect(page.locator('.source-picker')).not.toContainText('newest');
});

test('asks before it stops a printer that runs, and not one that only starts', async ({ page }) => {
  const power = (now: 'starting' | 'on') => page.evaluate((n) => (window as unknown as Hooked).hooks.power(n), now);
  const released = () => page.evaluate(() => (window as unknown as Hooked).hooks.released);
  await open(page, 'ok', '&leaving');
  await start(page).click();
  await ready(page);
  await power('on');
  await stopped(page).press('Enter');
  const stay = page.getByRole('button', { name: 'Keep it running' });
  await expect(page.getByText('This switches the printer off.')).toBeVisible();
  await expect(stay).toBeFocused();
  await stay.press('Enter');
  await expect(stopped(page)).toBeFocused();
  expect(await released()).toBe(0);
  await stopped(page).click();
  await page.getByRole('button', { name: 'Switch it off' }).click();
  await expect(start(page)).toBeVisible();
  expect(await released()).toBe(1);
  await start(page).click();
  await ready(page);
  await power('starting');
  await stopped(page).click();
  await expect(start(page)).toBeVisible();
  expect(await released()).toBe(2);
});

test('says that the firmware is ready only until the power is on', async ({ page }) => {
  const power = (now: 'starting' | 'on' | 'switched off', software?: string, forgeX?: string) => page.evaluate(([n, v, f]) => (window as unknown as Hooked).hooks.power(n!, v, f), [now, software, forgeX] as const);
  const line = page.locator('.source-picker .sp-view p').first();
  await open(page);
  await start(page).click();
  await ready(page);
  await stopped(page).focus();
  await power('starting');
  await expect(line).toHaveText('Firmware 5.2.0 is starting.');
  await expect(page.getByText(lost)).toBeVisible();
  await power('on');
  await expect(line).toHaveText('Firmware 5.2.0 runs.');
  await expect(page.getByRole('status')).toHaveText('Firmware 5.2.0 runs.');
  await expect(page.getByText('is ready')).toHaveCount(0);
  await power('on', '5.2.0', '1.4.2');
  await expect(line).toHaveText('Firmware 5.2.0 with Forge-X 1.4.2 runs.');
  await power('switched off', '5.2.0', '1.4.2');
  await expect(line).toHaveText('The printer with firmware 5.2.0 and Forge-X 1.4.2 is switched off.');
  // After a restart with another package on the stick.
  await power('on', '5.2.0');
  await expect(line).toHaveText('Firmware 5.2.0 runs.');
  await power('on', '5.1.9');
  await expect(line).toHaveText('Firmware 5.1.9 runs. The printer was delivered with 5.2.0.');
  await power('switched off', '5.2.0');
  await expect(line).toHaveText('The printer with firmware 5.2.0 is switched off.');
  await power('on', '5.2.0');
  await expect(line).toHaveText('Firmware 5.2.0 runs.');
  await expect(stopped(page)).toBeFocused();
  await stopped(page).click();
  // The next one is off again.
  await giveImage(page, 'mine.img', small());
  await expect(line).toHaveText('The image of your printer is ready.');
  await power('on');
  await expect(line).toHaveText('The firmware of your image runs.');
  await power('switched off');
  await expect(line).toHaveText('The printer with your image is switched off.');
});

test('official firmware: another version, straight from FlashForge if it allows that', async ({ page }) => {
  await open(page, 'vendor');
  await page.getByLabel('Version').selectOption('5.1.9');
  await start(page).click();
  await expect(page.getByText('Firmware 5.1.9 is ready.', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/came from FlashForge's server/)).toBeVisible();
});

test('a FlashForge server that never answers is given up after a moment', async ({ page }) => {
  await open(page, 'silent');
  const waited: number[] = [];
  let asked = 0;
  page.on('request', (r) => { if (r.url().includes('/vendor/')) asked = Date.now(); });
  page.on('requestfailed', (r) => { if (r.url().includes('/vendor/')) waited.push(Date.now() - asked); });
  await start(page).click();
  await expect(stopped(page)).toBeVisible();
  await expect(page.getByText(/came from a public firmware archive/)).toBeVisible();
  // The limit is 1.5 s; the rest is for a busy test host.
  expect(waited).toHaveLength(1);
  expect(waited[0]).toBeLessThan(4000);
});

test('a download can be cancelled and another firmware chosen', async ({ page }) => {
  await open(page, 'slow');
  const gone: string[] = [];
  page.on('requestfailed', (r) => { if (r.url().includes('/archive/')) gone.push(r.url()); });
  await start(page).click();
  await expect(page.getByText(/^Downloading firmware 5\.2\.0 from a public firmware archive/).first()).toBeVisible();
  await expect(page.getByText(/^1 MB of 7 MB, 15 %$/)).toBeVisible();
  await expect(page.getByText(/did not give this page the file, so an unchanged copy is used/)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(start(page)).toBeFocused();
  await expect(page.getByRole('status')).toHaveText('Cancelled. Choose a firmware.');
  await expect.poll(() => gone.length).toBeGreaterThan(0);
  await choose(page, 'Official firmware from a file');
  await page.getByLabel('Update package (.tgz)').setInputFiles(file('own.tgz', pack('5.2.0')));
  await expect(stopped(page)).toBeVisible();
  expect(await handed(page)).toBe(1);
});

for (const [name, reason] of [['mismatch', "differs from FlashForge's official package"], ['down', 'the server answered HTTP 503, 5 times in a row']] as const) {
  test(`an archive that is ${name} is asked again, then gives a reason, a button and no disk`, async ({ page }) => {
    test.setTimeout(60_000);
    await open(page, name);
    await start(page).click();
    await expect(page.getByText(/Trying again\.$/)).toBeVisible();
    await expect(page.getByRole('alert')).toContainText(reason, { timeout: 40_000 });
    expect(await handed(page)).toBe(0);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('alert')).toBeHidden();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(start(page)).toBeFocused();
    expect(await handed(page)).toBe(0);
  });
}

test('a package from a file: links, a refusal, then the right file', async ({ page }) => {
  await open(page);
  await choose(page, 'Official firmware from a file');
  await expect(page.getByRole('link', { name: 'Download 5.2.0 from FlashForge (7 MB)' })).toHaveAttribute('href', /vendor\/ok\/5\.2\.0\.tgz$/);
  const input = page.getByLabel('Update package (.tgz)');
  await input.setInputFiles(file('a.tgz', pack('5.2.0').subarray(9)));
  await expect(page.getByRole('alert')).toContainText('with firmware 5.2.0 (6,815,744 bytes) or 5.1.9');
  const changed = pack('5.1.9');
  changed[2_500_000]! ^= 1;
  await input.setInputFiles(file('a.tgz', changed));
  await expect(page.getByRole('alert')).toContainText('It is damaged or was changed');
  await input.setInputFiles(file('a.tgz', pack('5.1.9')));
  await expect(page.getByText('Firmware 5.1.9 is ready.', { exact: true }).first()).toBeVisible();
});

test('only the chosen way shows its controls', async ({ page }) => {
  await open(page);
  const own = [start(page), page.getByLabel('Update package (.tgz)'), page.getByLabel('eMMC image')];
  for (const [i, way] of ['Official firmware', 'Official firmware from a file', 'Image of your own printer'].entries()) {
    await choose(page, way);
    for (const [k, control] of own.entries()) await expect(control).toBeVisible({ visible: k === i });
    await expect(page.locator('.go:visible')).toHaveCount(1);
    await expect(own[i]!).toHaveClass('go');
  }
});

test('own raw image: read in place, given back on change', async ({ page }) => {
  await open(page);
  await choose(page, 'Image of your own printer');
  await expect(page.getByText(/^The image stays in this browser/)).toContainText(lost);
  await giveImage(page, 'mine.img', small());
  await expect(page.getByText('The image of your printer is ready.', { exact: true }).first()).toBeVisible();
  expect(Buffer.from(await read(page, 2128 * SECTOR + 3, 13)).toString()).toBe('rootfs-marker');
  await expect(page.getByText(/^Your image stays in this browser and is not uploaded\./)).toContainText(lost);
  await stopped(page).click();
  await expect(page.getByLabel('eMMC image')).toBeFocused();
  expect(await page.evaluate(() => (window as unknown as Hooked).hooks.released)).toBe(1);
});

test('a machine that stopped by itself: the reason, and the way on takes the focus', async ({ page }) => {
  const end = (again: string | null) => page.evaluate((a) => (window as unknown as Hooked).hooks.end('It stopped: exit code 1.', a), again);
  await open(page);
  await giveImage(page, 'mine.img', small());
  await stopped(page).focus();
  await end(null);
  await expect(page.getByRole('heading', { name: 'The printer has stopped' })).toBeVisible();
  await expect(page.getByText('It stopped: exit code 1.').first()).toBeVisible();
  await expect(page.getByText('is ready')).toHaveCount(0);
  const choice = page.getByRole('button', { name: 'Choose the firmware again' });
  await expect(choice).toBeFocused();
  await choice.click();
  await expect(page.getByRole('heading', { name: 'Start the real firmware' })).toBeVisible();

  // The next machine has not stopped.
  await giveImage(page, 'mine.img', small());
  await expect(stopped(page)).toBeVisible();
  await end('Start it again');
  await expect(page.getByRole('button', { name: 'Choose another firmware' })).toBeVisible();
  await expect(page.locator('.go:visible')).toHaveText(['Start it again']);
  await page.getByRole('button', { name: 'Start it again' }).click();
  await expect(page).toHaveTitle('Start it again');
});

test('own .gz image: shows the space first, unpacks, and the copy goes away', async ({ page }) => {
  await open(page);
  const outside: string[] = [];
  page.on('request', (r) => outside.push(r.url()));
  await giveImage(page, 'mine.img.gz', gzipSync(small()));
  await expect(page.getByText(/Unpacking it takes 11 MB of this browser's storage\. .+ are free\./).first()).toBeVisible();
  expect([await handed(page), await stored(page)]).toEqual([0, 0]);
  await expect(page.locator('.go:visible')).toHaveText(['Unpack 11 MB and start']);
  await page.getByRole('button', { name: 'Unpack 11 MB and start' }).click();
  await expect(stopped(page)).toBeVisible();
  await expect(page.locator('.go:visible')).toHaveCount(0);
  expect(await stored(page)).toBe(1);
  expect(Buffer.from(await read(page, SMALL[7]! * SECTOR - 3, 3)).toString()).toBe('end');
  expect(outside.filter((u) => u.startsWith('http') && !u.endsWith('.woff2'))).toEqual([]);
  await stopped(page).click();
  await expect.poll(() => stored(page)).toBe(0);
  // A page that is left with a copy: the next visit deletes it.
  await giveImage(page, 'mine.img.gz', gzipSync(small()));
  await page.getByRole('button', { name: 'Unpack 11 MB and start' }).click();
  await expect(stopped(page)).toBeVisible();
  await page.reload();
  await expect.poll(() => stored(page)).toBe(0);
});

test('refused images give their reason', async ({ page }) => {
  await open(page);
  const joined = Buffer.concat([small().subarray(0, 6e6), small().subarray(6e6)].map((d) => gzipSync(d)));
  await giveImage(page, 'joined.gz', joined);
  // Firefox refuses a file this small before the question about the space.
  const unpack = page.getByRole('button', { name: /^Unpack/ });
  await expect(unpack.or(page.getByRole('alert'))).toBeVisible();
  if (await unpack.isVisible()) await unpack.click();
  await expect(page.getByRole('alert')).toContainText('made of several compressed files joined together');
  await giveImage(page, 'tiny.gz', Buffer.concat([gzipSync(small().subarray(0, 5000)), gzipSync(small().subarray(5000))]));
  await expect(page.getByRole('alert')).toContainText('made of several compressed files joined together');
  await giveImage(page, 'junk.gz', Buffer.concat([gzipSync(small()), Buffer.from('trailing junk')]));
  await expect(unpack.or(page.getByRole('alert'))).toBeVisible();
  if (await unpack.isVisible()) await unpack.click();
  await expect(page.getByRole('alert')).toContainText('damaged or incomplete');
  await giveImage(page, 'a.img', small(SMALL_DISK, ['env', 'boot']));
  await expect(page.getByRole('alert')).toContainText('not an Adventurer 5M image');
  expect([await handed(page), await stored(page)]).toEqual([0, 0]);
});

test('keyboard: tab order, arrow keys between the ways, focus follows the steps', async ({ page }) => {
  await open(page);
  const official = page.getByRole('radio', { name: 'Official firmware', exact: true });
  await official.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Version')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(keep(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(start(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(stopped(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(start(page)).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+Tab');
  await expect(official).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: 'Official firmware from a file' })).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: /^Download 5\.2\.0/ })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Update package (.tgz)')).toBeFocused();
});

test('a page without a machine shows a notice and nothing to start', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/fw/')) asked.push(r.url()); });
  await open(page, 'nomachine');
  await expect(page.getByText(/^The real firmware is not available here yet/).first()).toBeVisible();
  await expect(page.locator('.source-picker :is(button, input, select)')).toHaveCount(0);
  expect(asked).toEqual([]);
});

test('without a publishable pack the own image is offered alone, with the reason', async ({ page }) => {
  // Opens the page three times.
  test.setTimeout(60_000);
  for (const name of ['none', 'local']) {
    await open(page, name);
    await expect(page.getByText(/^The official firmware is not offered yet, because/)).toBeVisible();
    await expect(page.locator('.source-picker :is(button, input, select)')).toHaveCount(1);
    await page.getByLabel('eMMC image').setInputFiles(file('mine.img', small()));
    await expect(stopped(page)).toBeVisible();
    await stopped(page).click();
    await expect(page.getByLabel('eMMC image')).toBeFocused();
    await page.getByLabel('eMMC image').setInputFiles(file('bad.img', small(SMALL_DISK, ['env'])));
    await expect(page.getByRole('alert')).toContainText('not an Adventurer 5M image');
  }
  await open(page, 'local', '&local');
  await expect(start(page)).toBeVisible();
});

test('a version whose list does not come is named, and the other one is offered', async ({ page }) => {
  await page.route('**/fw/ok/5.2.0/recipe.json', (r) => r.fulfill({ status: 403 }));
  await open(page);
  await expect(page.getByText(/^Firmware 5\.2\.0 cannot be offered now\. .+HTTP 403/)).toBeVisible();
  await expect(page.getByText('Version 5.1.9', { exact: true })).toBeVisible();
  await expect(start(page)).toBeVisible();
  await page.unrouteAll();
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'Version' }).locator('option')).toHaveCount(2);
  await expect(page.getByText(/cannot be offered now/)).toHaveCount(0);
});

test('after another try for the lists the official firmware is selected', async ({ page }) => {
  await page.route('**/fw/ok/*/recipe.json', (r) => r.fulfill({ status: 403 }));
  await open(page);
  await expect(page.getByText(/^The official firmware cannot be offered now\. .+HTTP 403/)).toBeVisible();
  await page.unrouteAll();
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByRole('radio', { name: 'Official firmware', exact: true })).toBeChecked();
  await expect(start(page)).toBeVisible();
});

const keep = (page: Page) => page.getByRole('checkbox', { name: 'Keep the package in this browser for the next visit' });
const ready = (page: Page) => expect(page.getByText('Firmware 5.2.0 is ready.', { exact: true }).first()).toBeVisible();
/** Requests for package chunks, without the two probes. */
function chunkRequests(page: Page): string[] {
  const all: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/archive/') && r.headers().range !== 'bytes=0-511') all.push(r.headers().range ?? ''); });
  return all;
}

test('the package is kept only if asked, reused on the next visit, and deleted on demand', async ({ page }) => {
  await open(page);
  await expect(keep(page)).not.toBeChecked();
  await expect(keep(page)).toHaveAccessibleDescription(/stores FlashForge's update package \(7 MB\) and nothing else/);
  await start(page).click();
  await ready(page);
  await open(page);
  await expect(start(page)).toBeVisible(); // nothing was stored
  await keep(page).check();
  await start(page).click();
  await expect(page.getByText(/A copy stays in this browser for your next visit/)).toBeVisible();

  const chunks = chunkRequests(page);
  await open(page, 'down'); // the archive is gone
  await expect(page.getByText('Stored in this browser: firmware 5.2.0, 7 MB.')).toBeVisible();
  await page.getByRole('button', { name: 'Start with firmware 5.2.0' }).click();
  await expect(page.getByText(/^It was stored in this browser, and every part matches/)).toBeVisible();
  const bytes = await read(page, 2 * SECTOR, 8 * SECTOR);
  expect(Buffer.from(bytes).equals(pack('5.2.0').subarray(1_048_000, 1_048_000 + 8 * SECTOR))).toBe(true);
  expect(chunks).toEqual([]);

  await stopped(page).click();
  await page.getByLabel('Version').selectOption('5.1.9');
  await expect(keep(page)).toHaveAccessibleDescription(/It replaces the stored firmware 5\.2\.0/);
  await page.getByRole('button', { name: 'Delete the stored package' }).click();
  await expect(start(page)).toBeFocused();
  await expect(page.getByRole('status')).toHaveText('The stored package was deleted.');
  await expect(page.getByText(/^Stored in this browser/)).toBeHidden();
  await page.reload();
  await expect(start(page)).toBeVisible();
});

test('a cancelled download continues where it stopped', async ({ page }) => {
  await open(page, 'slow'); // delivers the first chunk only
  await keep(page).check();
  await start(page).click();
  await expect(page.getByText(/^1 MB of 7 MB/)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText('Stored in this browser: 1 MB of 7 MB of firmware 5.2.0. A download continues from there.')).toBeVisible();
  const chunks = chunkRequests(page);
  await open(page);
  await expect(keep(page)).toBeChecked();
  await page.getByRole('button', { name: 'Download 6 MB and start' }).click();
  await expect(page.getByText(/^Part of it was stored in this browser, the rest came from a public firmware archive/)).toBeVisible();
  expect(chunks).toHaveLength(6); // of 7
});

test('eviction, a full quota and a window without storage end in a normal download', async ({ page, context }) => {
  await open(page);
  await keep(page).check();
  await start(page).click();
  await ready(page);
  await stopped(page).click();
  await page.evaluate(async () => { for (const name of await caches.keys()) await caches.delete(name); }); // the page still lists them
  await page.getByRole('button', { name: 'Start with firmware 5.2.0' }).click();
  await ready(page);
  await expect(page.getByRole('alert')).toHaveCount(0);

  const full = await context.newPage();
  await full.addInitScript(() => { Cache.prototype.put = () => Promise.reject(new DOMException('full', 'QuotaExceededError')); });
  await full.goto(`${PICKER.url}?case=ok`);
  await full.evaluate(async () => { for (const name of await caches.keys()) await caches.delete(name); });
  await full.reload();
  await keep(full).check();
  await start(full).click();
  await expect(full.getByText(/This browser could not keep a copy/)).toBeVisible();

  const closed = await context.newPage();
  await closed.addInitScript(() => { CacheStorage.prototype.open = () => Promise.reject(new DOMException('no', 'SecurityError')); });
  await open(closed);
  await expect(keep(closed)).toBeHidden();
  await start(closed).click();
  await ready(closed);
});

test('a refusal is brought into view in a low window', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 180 });
  await open(page);
  await choose(page, 'Image of your own printer');
  const input = page.getByLabel('eMMC image');
  // Twice: the second file is refused with the same words.
  for (const name of ['one.img', 'two.img']) {
    await input.evaluate((e) => { e.scrollIntoView({ block: 'start' }); });
    await expect(page.getByRole('heading', { name: 'Start the real firmware' })).not.toBeInViewport();
    await input.setInputFiles(file(name, Buffer.from('no image')));
    await expect(page.getByRole('alert')).toBeInViewport({ ratio: 0.98 });
  }
});

test('360 px: nothing is cut off, controls are at least 24 px high', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await open(page);
  for (const way of ['Official firmware', 'Official firmware from a file', 'Image of your own printer']) {
    await choose(page, way);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    for (const control of await page.locator('.source-picker :is(button, select, .sp-pick, input[type=file]):visible').all()) {
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(24);
    }
  }
});
