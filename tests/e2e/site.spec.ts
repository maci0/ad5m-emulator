// End-to-end checks of the built site. The server sends no COOP or COEP
// headers, as on GitHub Pages.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test, type Page } from '@playwright/test';

/** Collect console errors, page errors, failed requests and requests outside the base path. */
function watch(page: Page, base: string): string[] {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()} (${m.location().url})`);
  });
  page.on('pageerror', (e) => problems.push(`page: ${e.message}`));
  page.on('request', (r) => {
    if (/^https?:/.test(r.url()) && !r.url().startsWith(base)) problems.push(`outside base: ${r.url()}`);
  });
  page.on('response', (r) => {
    if (r.status() >= 400) problems.push(`HTTP ${r.status()}: ${r.url()}`);
  });
  return problems;
}

/** Software rendering of the main page keeps a CI runner busy for 10 to 20 s per load. */
const SCENE_TIMEOUT = 90_000;

/** Open a page and wait until the service worker reload has isolated it. */
async function openIsolated(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await page.waitForFunction(() => window.crossOriginIsolated, undefined, { timeout: path === './' ? 40_000 : 10_000 });
  await page.waitForLoadState('load');
}

for (const path of ['./', './panels.html']) {
  test(`${path} loads without console errors or requests outside the base path`, async ({ page, baseURL }) => {
    if (path === './') test.setTimeout(SCENE_TIMEOUT);
    const problems = watch(page, baseURL!);
    await openIsolated(page, path);
    await page.waitForLoadState('networkidle');
    expect(problems).toEqual([]);
  });

  test(`${path} is isolated by the service worker, after exactly one reload`, async ({ page, baseURL }) => {
    if (path === './') test.setTimeout(SCENE_TIMEOUT);
    let loads = 0;
    let documents = 0;
    page.on('load', () => loads++);
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) documents++;
    });
    const first = await page.goto(path);
    expect(first!.headers()['cross-origin-embedder-policy']).toBeUndefined();
    await expect.poll(() => loads, { timeout: 40_000 }).toBeGreaterThanOrEqual(2);
    // A page that is going to reload is never settled, so a third document
    // is counted by the time one says so.
    await page.waitForFunction(() => document.documentElement.dataset['isolation'] === 'settled');
    expect(documents).toBe(2);
    expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(true);
    expect(await page.evaluate(async () => (await navigator.serviceWorker.ready).scope)).toBe(baseURL!);
    expect(await page.evaluate(() => new SharedArrayBuffer(8).byteLength)).toBe(8);
  });
}

test('synthetic backend advances the clock', async ({ page }) => {
  await openIsolated(page, './panels.html');
  const vitals = page.getByRole('region', { name: 'Emulator vitals and boot timeline' });
  const seconds = async () => Number(/Virtual time: ([\d.]+) s/.exec(await vitals.innerText())?.[1] ?? NaN);
  await expect.poll(seconds).toBeGreaterThan(0);
  const before = await seconds();
  await expect.poll(seconds).toBeGreaterThan(before + 1);
});

for (const [name, region] of [
  ['thermal', 'Thermal temperatures and heater duty'],
  ['motion', 'Motion step rates and CoreXY position'],
  ['MMIO trace', 'MMIO Trace'],
  ['Klipper UART', 'UART Klipper protocol decoder'],
] as const) {
  test(`${name} panel values change`, async ({ page }) => {
    await openIsolated(page, './panels.html');
    const panel = page.getByRole('region', { name: region, exact: true });
    await expect(panel).toContainText(/\d/);
    await page.waitForTimeout(500);
    const before = await panel.innerText();
    await expect.poll(() => panel.innerText()).not.toBe(before);
  });
}

test('memory map shows access heat', async ({ page }) => {
  await openIsolated(page, './panels.html');
  const map = page.getByRole('region', { name: 'Memory Map', exact: true });
  const heat = () => map.evaluate((el) =>
    [...el.querySelectorAll<HTMLElement>('button div')].filter((d) => parseFloat(d.style.width) > 0).length);
  await expect.poll(heat).toBeGreaterThan(0);
});

test('a fault toggle reaches the backend', async ({ page }) => {
  await openIsolated(page, './panels.html');
  await page.getByLabel(/Axis blocked/).check();
  await expect(page.getByRole('region', { name: 'Motion step rates and CoreXY position' })).toContainText('[STALL]');
});

test('input toggles show the backend state', async ({ page }) => {
  await openIsolated(page, './panels.html');
  for (const on of [/Filament present/, /Door closed/, /Lid closed/]) await expect(page.getByLabel(on)).toBeChecked();
  for (const off of [/USB stick/, /Nozzle clog/]) await expect(page.getByLabel(off)).not.toBeChecked();
});

test('the main page prints a simulated part and says so', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await openIsolated(page, './');
  await expect(page.getByText('The official printer firmware is not running in this version yet.')).toBeVisible();
  await expect(page.getByText('Not affiliated with or endorsed by FlashForge.')).toBeVisible();
  const view = page.locator('#view');
  await expect(view).toHaveAttribute('data-x', /\d/, { timeout: 25_000 });
  const x = await view.getAttribute('data-x');
  await expect(view).not.toHaveAttribute('data-x', x!, { timeout: 15_000 });
  expect(Number(await view.getAttribute('data-beads'))).toBeGreaterThan(100);
});

test('the way to a live machine says that there is none yet', async ({ page }) => {
  await openIsolated(page, './');
  await expect(page.getByText('Simulated run, no firmware.')).toBeVisible({ timeout: 25_000 });
  const open = page.getByRole('button', { name: 'Live machine' });
  await open.click({ timeout: 15_000 });
  await expect(page.locator('#start .sp-view').getByText('The live machine is not available yet.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#start')).toBeHidden();
  await expect(open).toBeFocused();
});

test('mouse and keyboard touch the display in panel pixels', async ({ page }) => {
  // Software rendering is slow; the view is small and there at once.
  await page.setViewportSize({ width: 480, height: 640 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openIsolated(page, './');
  const view = page.locator('#view');
  await expect(view).toHaveAttribute('data-x', /\d/, { timeout: 25_000 });
  await page.getByRole('button', { name: 'Screen', exact: true }).click();
  await expect(page.locator('#hint')).toBeVisible();
  const pad = page.locator('.touchpad');
  await expect(pad).toBeVisible();
  await page.waitForTimeout(500);
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(view).toHaveAttribute('data-touch', /,down$/);
  const [x, y] = (await view.getAttribute('data-touch'))!.split(',').map(Number);
  expect(Math.abs(x! - 400)).toBeLessThan(12);
  expect(Math.abs(y! - 240)).toBeLessThan(12);
  await page.mouse.up();
  await expect(view).toHaveAttribute('data-touch', `${x},${y},up`);
  await pad.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.down('Enter');
  await expect(view).toHaveAttribute('data-touch', `${x! + 16},${y},down`);
  await page.keyboard.up('Enter');
  await expect(view).toHaveAttribute('data-touch', `${x! + 16},${y},up`);
});

test.fixme('the machine boots in the browser (G7)', async () => {
  // Waits for feat/wasm: web/src/twin/wasm-backend.ts and the WASM build.
});
