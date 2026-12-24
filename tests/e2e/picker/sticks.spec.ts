// The ready-made stick of a package that the site has: one press, what is said
// when it does not come, and the copy that the browser keeps.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, type Page, test } from '@playwright/test';
import { PICKER } from '../run.ts';
import { PACKAGE, packageBytes } from './package.ts';

declare const window: { onStick(): string[] };

const view = (page: Page) => page.getByRole('group', { name: 'Ready-made sticks' });
const said = (page: Page) => view(page).getByRole('status');
const press = (page: Page) => view(page).getByRole('button', { name: PACKAGE.label }).click();
const named = (page: Page, name: string) => view(page).getByRole('button', { name });
const onStick = (page: Page) => page.evaluate(() => window.onStick());
const THERE = [`${PACKAGE.name} ${PACKAGE.size}`];
const KEPT = 'This browser keeps Forge-X 0.0.1, 3 MB';

test.beforeEach(async ({ page }) => {
  // The WebKit of Playwright gives a site 1,000 MiB, a private window of Chromium, as here, a part of the memory: less than a package is kept for.
  await page.addInitScript(() => {
    StorageManager.prototype.estimate = () => Promise.resolve({ quota: 1e10, usage: 0 });
    FileSystemWritableFileStream.prototype.truncate = () => Promise.resolve();
  });
});

async function open(page: Page, name: string): Promise<{ asked: string[] }> {
  const asked: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/packages/')) asked.push(r.url()); });
  await page.goto(`${PICKER.url}sticks.html?${name}`);
  await expect(named(page, PACKAGE.label)).toBeEnabled();
  return { asked };
}

test('one press puts it on the stick, and the next time it needs no network', async ({ page, context, browserName }) => {
  // A private window of WebKit, as every one here, forgets its caches when the last page that holds them goes. A profile keeps them.
  if (browserName === 'webkit') await open(await context.newPage(), 'none');
  const { asked } = await open(page, 'ok');
  await expect(view(page)).toContainText('is by Somebody, not by us');
  await expect(view(page).getByText(KEPT)).toBeHidden();
  await press(page);
  await expect.poll(() => onStick(page)).toEqual(THERE);
  await expect(view(page).getByText(KEPT)).toBeVisible();
  await expect(said(page)).toBeHidden();
  expect(asked.length).toBe(1);

  await page.reload();
  await expect(view(page).getByText(KEPT)).toBeVisible();
  expect(await onStick(page)).toEqual([]);
  await context.setOffline(true);
  await press(page);
  await expect.poll(() => onStick(page)).toEqual(THERE);
  expect(asked.length).toBe(1);

  // What is on the stick stays when the visitor frees the room.
  await named(page, 'Delete the kept package').click();
  await expect(view(page).getByText(KEPT)).toBeHidden();
  await expect(named(page, PACKAGE.label)).toBeFocused();
  expect(await onStick(page)).toEqual(THERE);
  await context.setOffline(false);
  await page.reload();
  await expect(named(page, PACKAGE.label)).toBeEnabled();
  await press(page);
  await expect.poll(() => onStick(page)).toEqual(THERE);
  expect(asked.length).toBe(2);
});

test('a download that breaks off goes on where it stopped', async ({ page }) => {
  const { asked } = await open(page, 'broken');
  await press(page);
  await expect.poll(() => onStick(page), { timeout: 20_000 }).toEqual(THERE);
  expect(asked.length).toBe(2);
});

for (const [name, why, times] of [
  ['wrong', 'the data is not that of the original file (checksum)', 2],
  ['cut', 'the connection broke off', 5],
  ['gone', 'is no longer on this site', 2],
] as const) {
  test(`${name}: the reason is said, and the visitor can bring the file`, async ({ page }) => {
    test.slow();
    const { asked } = await open(page, name);
    const tabs: unknown[] = [];
    page.context().on('page', (p) => tabs.push(p));
    await press(page);
    const link = view(page).getByRole('link', { name: 'Download it from GitHub' });
    await expect(link).toBeVisible({ timeout: 45_000 });
    await expect(said(page)).toContainText(why);
    await expect(said(page)).toContainText('Download Forge-X 0.0.1 from its release at GitHub, then choose the file here.');
    await expect(link).toHaveAttribute('href', PACKAGE.link);
    await expect(named(page, 'Try again')).toBeVisible();
    // No tab opens by itself so long after the press.
    expect([asked.length, tabs.length, await onStick(page)]).toEqual([times, 0, []]);

    const choose = async (buffer: Buffer) => {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), named(page, 'Choose the downloaded file').click()]);
      await chooser.setFiles({ name: 'download (1).tgz', mimeType: 'application/gzip', buffer });
    };
    await choose(Buffer.from('short'));
    await expect(said(page)).toContainText('it has 5 bytes, the package has 3,000,000');
    await choose(Buffer.from(packageBytes()));
    await expect.poll(() => onStick(page)).toEqual(THERE);
    // The visitor's own download is kept as well.
    await expect(view(page).getByText(KEPT)).toBeVisible();
  });
}

test('the progress is seen, and a cancelled download puts nothing on the stick', async ({ page }) => {
  await open(page, 'slow');
  await press(page);
  await expect(said(page)).toContainText('Loading Forge-X 0.0.1, 3 MB.');
  const bar = view(page).getByRole('progressbar');
  await expect(bar).toHaveJSProperty('max', PACKAGE.size);
  await expect.poll(() => bar.evaluate((b) => (b as HTMLProgressElement).value)).toBeGreaterThan(0);
  await expect(named(page, PACKAGE.label)).toBeDisabled();
  await named(page, 'Cancel').click();
  await expect(said(page)).toBeHidden();
  await expect(bar).toBeHidden();
  await expect(named(page, PACKAGE.label)).toBeEnabled();
  expect(await onStick(page)).toEqual([]);
  await expect(view(page).getByText(KEPT)).toBeHidden();
});

for (const full of ['refuses it', 'has little room', 'has less room than it says'] as const) {
  test(`a browser that ${full} still puts it on the stick, and keeps nothing`, async ({ page, browserName }) => {
    test.skip(full === 'has less room than it says' && browserName === 'webkit', 'A private window of WebKit, as every one here, has no files to ask with.');
    await page.addInitScript((how) => {
      if (how === 'refuses it') Cache.prototype.put = () => Promise.reject(new DOMException('full', 'QuotaExceededError'));
      else if (how === 'has little room') StorageManager.prototype.estimate = () => Promise.resolve({ quota: 1e9, usage: 0 });
      else FileSystemWritableFileStream.prototype.truncate = () => Promise.reject(new DOMException('full', 'QuotaExceededError'));
    }, full);
    await open(page, 'ok');
    await press(page);
    await expect.poll(() => onStick(page)).toEqual(THERE);
    await expect(said(page)).toBeHidden();
    await page.waitForTimeout(500);
    await expect(view(page).getByText(KEPT)).toBeHidden();
    await page.reload();
    await expect(named(page, PACKAGE.label)).toBeEnabled();
    expect(await page.evaluate(async () => (await (await caches.open('ad5m-emulator-packages')).keys()).length)).toBe(0);
  });
}

test('without a copy on the site the press starts the download of the browser', async ({ page, context }) => {
  const { asked } = await open(page, 'none');
  await expect(view(page)).not.toContainText('This site has an unchanged copy');
  await context.route('https://github.com/**', (route) => route.fulfill({ headers: { 'Content-Disposition': 'attachment' }, contentType: 'application/octet-stream', body: 'x' }));
  const release = context.waitForEvent('request', (r) => r.url() === PACKAGE.link);
  await press(page);
  await release;
  await expect(said(page)).toContainText('GitHub lets no page load it. When it is done, choose the file here.');
  await expect(view(page).getByRole('link', { name: 'Download again' })).toBeVisible();
  expect(asked).toEqual([]);
});

test('offline, without a kept package, it is said and no tab opens', async ({ page, context }) => {
  await open(page, 'none');
  await context.setOffline(true);
  const tabs: unknown[] = [];
  context.on('page', (p) => tabs.push(p));
  await press(page);
  await expect(said(page)).toContainText('This browser is offline. Download Forge-X 0.0.1 from its release at GitHub');
  expect(tabs).toEqual([]);
});
