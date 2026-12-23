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

for (const path of ['./', './panels.html', './licences.html']) {
  test(`${path} loads without console errors or requests outside the base path`, async ({ page, baseURL }) => {
    if (path === './') test.setTimeout(SCENE_TIMEOUT);
    const problems = watch(page, baseURL!);
    await openIsolated(page, path);
    await page.waitForLoadState('networkidle');
    expect(problems).toEqual([]);
  });

  test(`${path} is isolated by the service worker, after exactly one reload`, async ({ page, baseURL }) => {
    if (path === './') test.setTimeout(SCENE_TIMEOUT);
    let documents = 0;
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) documents++;
    });
    const first = await page.goto(path);
    expect(first!.headers()['cross-origin-embedder-policy']).toBeUndefined();
    // Not the load events: a small page reloads before its first one.
    await expect.poll(() => documents, { timeout: 40_000 }).toBeGreaterThanOrEqual(2);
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

test('the memory map counts accesses', async ({ page }) => {
  await openIsolated(page, './panels.html');
  const map = page.getByRole('region', { name: 'Memory Map', exact: true });
  // Blocks with accesses in the last second or so.
  await expect.poll(async () => Number(await map.getAttribute('data-active'))).toBeGreaterThan(0);
  // The simulated run has no DRAM traffic to measure.
  await expect(map.getByText('This source reports no DRAM traffic.')).toBeVisible();
  await expect(map.getByRole('img', { name: /Recent traffic in DRAM/ })).toBeHidden();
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
  await expect(page.locator('#start').getByText('The live machine is not available yet. Until it is, this page shows a simulated run.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#start')).toBeHidden();
  await expect(open).toBeFocused();
});

test('a block of the memory map is shown in the printer', async ({ page }) => {
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Instruments' }).click();
  await page.getByRole('tab', { name: 'Memory map' }).click();
  const map = page.getByRole('region', { name: 'Memory Map', exact: true });
  await map.getByLabel('Go to a block').selectOption('0:67239936');
  await expect(map.getByRole('heading', { name: 'SMHC0 EMMC (T113-S3)' })).toBeVisible();
  await expect(map.getByText('0x04020000 to')).toBeVisible();
  await map.getByRole('button', { name: 'Show in 3D' }).click();
  await expect(page.getByRole('button', { name: 'Electronics' })).toHaveAttribute('aria-pressed', 'true');
});

test('the console shows the text from before it was opened', async ({ page }) => {
  await page.goto('./');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await page.locator('#dock-toggle').click();
  await page.getByRole('tab', { name: 'Console' }).click();
  await expect(page.locator('.xterm-rows')).toContainText('synthetic', { ignoreCase: true });
});

test('a fault set in the instruments is named beside the picture', async ({ page, baseURL }) => {
  test.setTimeout(SCENE_TIMEOUT);
  const problems = watch(page, baseURL!);
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  const notes = page.getByRole('list', { name: 'Faults and notes' });
  await expect(notes).toBeHidden();
  await page.getByRole('button', { name: 'Instruments' }).click();
  await page.getByRole('tab', { name: 'Faults' }).click();
  await page.getByLabel(/Bed detach/).check();
  await page.getByLabel(/Filament present/).uncheck();
  await expect(notes.getByText('Print loose on the plate.')).toBeVisible();
  await expect(notes.getByText('No filament at the sensor. The simulated run prints on regardless.')).toBeVisible();
  await page.getByLabel(/Hotend therm loose/).check();
  await page.getByLabel(/Bed therm loose/).check();
  await expect(notes.getByText(/^Hot end sensor hangs in the air/)).toBeVisible();
  await expect(notes.getByText(/^Bed sensor hangs in the air/)).toBeVisible();
  await page.getByLabel(/Hotend therm loose/).uncheck();
  await page.getByLabel(/Bed therm loose/).uncheck();
  await page.getByLabel(/Bed detach/).uncheck();
  await expect(notes.getByRole('listitem')).toHaveCount(1);
  expect(problems).toEqual([]);
});

test('an earlier layer can be looked at, and sound starts and stops', async ({ page, baseURL }) => {
  test.setTimeout(SCENE_TIMEOUT);
  const problems = watch(page, baseURL!);
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  const layer = page.getByRole('slider', { name: 'Layer' });
  // Rare controls are folded away, and the keyboard gets to them.
  await expect(layer).toBeHidden();
  const more = page.getByRole('button', { name: 'Controls' });
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(async () => Number(await layer.getAttribute('max'))).toBeGreaterThan(3);
  await layer.fill('2');
  await expect(page.getByText('Looking back at layer 3.')).toBeVisible();
  await expect(layer).toHaveAttribute('aria-valuetext', /^layer 3 of/);
  await layer.press('End');
  await expect(page.getByText('Looking back at layer')).toBeHidden();
  const sound = page.getByRole('button', { name: 'Sound' });
  await expect(sound).toHaveAttribute('aria-pressed', 'false');
  await sound.click();
  await expect(sound).toHaveAttribute('aria-pressed', 'true');
  await sound.click();
  await expect(sound).toHaveAttribute('aria-pressed', 'false');
  expect(problems).toEqual([]);
});

// The headless browser has no graphics card, so this is the software picture.
test('without a graphics card a click is handled within a second', async ({ page }) => {
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await expect(page.getByText('The picture is simplified')).toBeVisible();
  await page.evaluate(() => {
    const waits: number[] = [];
    Object.assign(window, { waits });
    // An event's time stamp is when the browser received the input.
    document.addEventListener('click', (e) => waits.push(performance.now() - e.timeStamp), true);
  });
  const room = page.getByRole('button', { name: 'Room lights' });
  for (let i = 0; i < 6; i++) await room.click({ timeout: 2000, delay: 40 });
  const waits = await page.evaluate(() => (window as unknown as { waits: number[] }).waits);
  expect(waits).toHaveLength(6);
  expect(Math.max(...waits)).toBeLessThan(1000);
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

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });

  test('one finger turns the view, two fingers zoom and move it, a tap picks a part', async ({ page }) => {
    test.setTimeout(SCENE_TIMEOUT);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openIsolated(page, './');
    await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
    const view = page.locator('#view');
    const camera = async () => {
      const [turn, , distance, ...target] = (await view.getAttribute('data-camera'))!.split(',').map(Number);
      return { turn: turn!, distance: distance!, target };
    };
    await expect(view).toHaveAttribute('data-camera', /\d/);
    const box = (await view.boundingBox())!;
    // Below the display, which takes touches for itself.
    const [cx, cy] = [box.x + box.width / 2, box.y + box.height * 0.7];
    const client = await page.context().newCDPSession(page);
    type Finger = [x: number, y: number];
    const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', fingers: Finger[]) =>
      client.send('Input.dispatchTouchEvent', { type, touchPoints: fingers.map(([x, y], id) => ({ x, y, id })) });
    const gesture = async (from: Finger[], to: Finger[]) => {
      await send('touchStart', from);
      for (let i = 1; i <= 6; i++) await send('touchMove', from.map(([x, y], f) => [x + ((to[f]![0] - x) * i) / 6, y + ((to[f]![1] - y) * i) / 6] as Finger));
      await send('touchEnd', []);
    };

    const start = await camera();
    await gesture([[cx - 60, cy]], [[cx + 60, cy]]);
    await expect.poll(async () => Math.abs((await camera()).turn - start.turn)).toBeGreaterThan(10);
    expect((await camera()).distance).toBeCloseTo(start.distance, 0);
    await expect(page.getByRole('button', { name: 'Printer', exact: true })).toHaveAttribute('aria-pressed', 'false');

    const turned = await camera();
    await gesture([[cx - 30, cy], [cx + 30, cy]], [[cx - 110, cy], [cx + 110, cy]]);
    await expect.poll(async () => (await camera()).distance).toBeLessThan(turned.distance * 0.7);

    const near = await camera();
    await gesture([[cx - 40, cy], [cx + 40, cy]], [[cx - 40, cy - 80], [cx + 40, cy - 80]]);
    await expect.poll(async () => Math.hypot(...(await camera()).target.map((v, i) => v - near.target[i]!))).toBeGreaterThan(20);
    expect((await camera()).turn).toBeCloseTo(near.turn, 0);

    // The page itself neither scrolled nor zoomed.
    expect(await page.evaluate(() => [window.scrollX, window.scrollY, window.visualViewport!.scale])).toEqual([0, 0, 1]);

    // Chromium makes no click of a tap within about 150 ms of a gesture, on any page.
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: 'Electronics' }).tap();
    await expect(page.getByRole('button', { name: 'Electronics' })).toHaveAttribute('aria-pressed', 'true');
    // 9 px beside the eMMC, which is 12 px wide here; the finger slips by 6 px.
    const [mx, my] = [box.x + box.width * 0.35 + 9, box.y + box.height * 0.46];
    await expect(async () => {
      await gesture([[mx, my]], [[mx + 6, my]]);
      await expect(page.getByRole('button', { name: /^eMMC storage/ })).toBeVisible({ timeout: 1500 });
    }).toPass({ timeout: 12_000 });
  });
});

test.fixme('the machine boots in the browser (G7)', async () => {
  // Waits for feat/wasm: web/src/twin/wasm-backend.ts and the WASM build.
});

test('the licence page shows every licence text and fits a phone', async ({ page }) => {
  await openIsolated(page, './licences.html');
  const row = page.locator('tbody').getByRole('link', { name: 'busybox', exact: true });
  await row.click();
  const part = page.locator('#pack-busybox');
  await expect(part).toBeInViewport();
  await part.getByText('LICENSE', { exact: true }).last().click();
  await expect(part.locator('details[open] pre')).toContainText('GNU GENERAL PUBLIC LICENSE');
  await expect(page.locator('.intro').getByText('based in part on the work of the Independent JPEG Group')).toBeVisible();
  await page.setViewportSize({ width: 360, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});
