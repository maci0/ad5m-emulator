// End-to-end checks of the built site. The server sends no COOP or COEP
// headers, as on GitHub Pages.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test, type Locator, type Page } from '@playwright/test';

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

/**
 * Waits for what comes, up to the limit of the test. Drawn in software on a busy computer, one frame can take longer than
 * the 5 s of an expect, and nothing in the page answers meanwhile.
 */
const COMES = { timeout: 0 } as const;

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

for (const path of ['./panels.html', './licences.html']) {
  test(`${path} fits a phone of 320 px`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await openIsolated(page, path);
    if (path === './panels.html') await expect(page.getByRole('region', { name: 'Register accesses' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  });
}

test('a contrast theme shows what is chosen', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  const back = (l: Locator, part?: string) => l.evaluate((e, p) => getComputedStyle(e, p).backgroundColor, part);
  const views = page.getByRole('group', { name: 'Camera views' });
  expect(await back(views.getByRole('button', { pressed: true }))).not.toBe(await back(views.getByRole('button', { pressed: false }).first()));
  expect(await back(page.getByRole('tab', { selected: true }))).not.toBe(await back(page.getByRole('tab', { selected: false }).first()));
  await page.getByRole('button', { name: 'Controls' }).click();
  const lights = page.getByRole('button', { name: 'Room lights' });
  const on = await back(lights, '::before');
  await lights.click();
  expect(await back(lights, '::before')).not.toBe(on);
});

test('synthetic backend advances the clock', async ({ page }) => {
  await openIsolated(page, './panels.html');
  const vitals = page.getByRole('region', { name: 'Emulator vitals and boot timeline' });
  const seconds = async () => Number(/Printer time\s+([\d.]+) s/.exec(await vitals.innerText())?.[1] ?? NaN);
  await expect.poll(seconds).toBeGreaterThan(0);
  const before = await seconds();
  await expect.poll(seconds).toBeGreaterThan(before + 1);
});

for (const [name, region] of [
  ['thermal', 'Thermal temperatures and heater duty'],
  ['motion', 'Motion step rates and CoreXY position'],
  ['register accesses', 'Register accesses'],
  ['Klipper messages', 'Klipper messages'],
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
  await expect(map.getByText('No DRAM traffic is reported.')).toBeVisible();
  await expect(map.getByRole('img', { name: /Recent traffic in DRAM/ })).toBeHidden();
});

test('the memory map stands still when its rates become known', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  // Opened, the map has no rates until it has seen two reports.
  const seen = await page.getByRole('tab', { name: 'Memory map' }).evaluate(async (tab: HTMLElement) => {
    await document.fonts.ready;
    tab.click();
    const heights = { counting: new Set<number>(), known: new Set<number>() };
    for (const end = performance.now() + 5000; performance.now() < end && !heights.known.size; ) {
      await new Promise(requestAnimationFrame);
      const map = document.querySelector('.memmap');
      const text = map?.querySelector('.mm-emmc')?.textContent ?? '';
      if (map && /Register accesses/.test(text)) heights[/counting/.test(text) ? 'counting' : 'known'].add(map.scrollHeight);
    }
    return { counting: [...heights.counting], known: [...heights.known] };
  });
  expect(seen.counting).toHaveLength(1);
  expect(seen.known).toEqual(seen.counting);
});

test('the public page leads to the program for your own computer, in its header or under "Controls"', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  const inHead = page.locator('.head').getByRole('link', { name: 'Run locally' });
  const inControls = page.locator('#extra').getByRole('link', { name: 'Run locally' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('./');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  const leads = async (link: typeof inHead): Promise<void> => {
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', 'https://github.com/maci0/ad5m-emulator/releases/latest');
    // In its own tab: leaving the page would switch off a printer that runs.
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noreferrer');
  };
  await leads(inHead);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(inHead).toBeHidden();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await inControls.scrollIntoViewIfNeeded();
  await leads(inControls);
});

test('the page of the local program does not offer itself', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await page.addInitScript(() => Object.assign(globalThis, { AD5M_LOCAL: {} }));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('./');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Run locally' })).toHaveCount(0);
});

test('the page of the local program tells its version, and of a newer one with the command', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await page.addInitScript(() => {
    const ask = globalThis.fetch;
    // Not page.route(): the service worker of the public page asks in its place.
    const answer = (...[url, init]: Parameters<typeof fetch>) => (url === './update.json' ? Promise.resolve(Response.json({ newer: '9.8.7' })) : ask(url, init));
    Object.assign(globalThis, { AD5M_LOCAL: { updates: true }, fetch: answer });
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('./');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 60_000 });
  await expect(page.locator('.head').getByText('Version 9.8.7 is out')).toBeVisible();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  const about = page.locator('#extra').getByText(/^Version \d+\.\d+\.\d+$/);
  await about.scrollIntoViewIfNeeded();
  await expect(about).toBeVisible();
  await expect(page.locator('#extra').getByText('ad5m-emulator 9.8.7 is out. To install it, in a terminal: ad5m-emulator update')).toBeVisible();
});

test('no button can be pressed before the page can answer it', async ({ page, baseURL }) => {
  // Hold the page's program back; what index.html shows is there already.
  let go = () => {};
  const held = new Promise<void>((r) => { go = r; });
  await page.route('**/*.js', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(baseURL!, { waitUntil: 'commit' });
  const instruments = page.getByRole('button', { name: 'Instruments', exact: true });
  await expect(instruments).toBeVisible();
  for (const b of await page.getByRole('button').all()) await expect(b).toBeDisabled();
  go();
  await expect(instruments).toBeEnabled({ timeout: 30_000 });
});

test('a fault toggle reaches the backend', async ({ page }) => {
  await openIsolated(page, './panels.html');
  await page.getByLabel(/axis: blocked/).check();
  await expect(page.getByRole('region', { name: 'Motion step rates and CoreXY position' })).toContainText('stalled');
});

test('input toggles show the backend state', async ({ page }) => {
  await openIsolated(page, './panels.html');
  for (const on of [/Filament present/, /Door closed/, /Lid closed/]) await expect(page.getByLabel(on)).toBeChecked();
  for (const off of [/USB stick/, /Nozzle: clogged/]) await expect(page.getByLabel(off)).not.toBeChecked();
});

test('the main page prints a simulated part and says so', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await openIsolated(page, './');
  // One line says it, and the whole sentence opens from there.
  const tag = page.getByRole('button', { name: 'Simulated run, no firmware' });
  await expect(tag).toBeVisible({ timeout: 25_000 });
  const whole = page.getByText('The official printer firmware is not running in this version yet.');
  await expect(whole).toBeHidden();
  await tag.focus();
  await page.keyboard.press('Enter');
  await expect(whole).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(whole).toBeHidden();
  await expect(page.getByText('Not affiliated with or endorsed by FlashForge.')).toBeVisible();
  const view = page.locator('#view');
  await expect(view).toHaveAttribute('data-x', /\d/, { timeout: 25_000 });
  const x = await view.getAttribute('data-x');
  await expect(view).not.toHaveAttribute('data-x', x!, { timeout: 15_000 });
  expect(Number(await view.getAttribute('data-beads'))).toBeGreaterThan(100);
});

test('the note about the project is in view whatever is open', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await openIsolated(page, './');
  await expect(page.getByRole('button', { name: 'Simulated run, no firmware' })).toBeVisible({ timeout: 25_000 });
  const note = page.locator('#note');
  for (const size of [{ width: 1280, height: 720 }, { width: 390, height: 780 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(size);
    for (const name of ['Controls', 'Instruments', 'Real firmware']) {
      const open = page.getByRole('button', { name, exact: true });
      await open.click();
      await expect(open).toHaveAttribute('aria-expanded', 'true');
      await expect(note).toContainText('Not affiliated with or endorsed by FlashForge.');
      // A trial click fails when something lies over the middle of the element.
      await note.click({ trial: true });
      await note.getByRole('link').click({ trial: true });
      await open.click();
      await expect(open).toHaveAttribute('aria-expanded', 'false');
    }
  }
  // Beside the sentence of a slow browser too, also at 200 percent zoom.
  await page.locator('#plain').evaluate((e) => { (e as HTMLElement).hidden = false; });
  for (const size of [{ width: 1280, height: 720 }, { width: 390, height: 780 }, { width: 844, height: 390 }, { width: 640, height: 360 }]) {
    await page.setViewportSize(size);
    const [box, plain, link, view] = await Promise.all([note, page.locator('#plain'), note.getByRole('link'), page.getByRole('button', { name: 'Exploded', exact: true })].map((l) => l.boundingBox()));
    for (const part of [plain!, link!]) {
      expect(part.y).toBeGreaterThanOrEqual(box!.y - 1);
      expect(part.y + part.height).toBeLessThanOrEqual(box!.y + box!.height + 1);
    }
    expect(box!.x >= view!.x + view!.width || box!.y >= view!.y + view!.height || view!.y >= box!.y + box!.height).toBe(true);
  }
});

test('the way to the real firmware says that there is none yet', async ({ page }) => {
  await openIsolated(page, './');
  await expect(page.getByRole('button', { name: 'Simulated run, no firmware' })).toBeVisible({ timeout: 25_000 });
  const open = page.getByRole('button', { name: 'Real firmware' });
  await open.click({ timeout: 15_000 });
  await expect(page.locator('#start').getByText('The real firmware is not available here yet. Until it is, this page shows a simulated run.')).toBeVisible();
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
  // Nothing takes input here, so the keyboard goes through it.
  const terminal = page.getByRole('textbox', { name: 'Terminal input' });
  await terminal.focus();
  await page.keyboard.press('Tab');
  await expect(terminal).not.toBeFocused();
  await terminal.focus();
  await page.keyboard.press('Escape');
  await expect(page.locator('#dock')).toBeHidden();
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
  await page.getByLabel(/Print: loose/).check();
  await page.getByLabel(/Filament present/).uncheck();
  await expect(notes.getByText('Print loose on the plate.')).toBeVisible();
  await expect(notes.getByText('No filament at the sensor. The simulated run prints on regardless.')).toBeVisible();
  await page.getByLabel(/Nozzle sensor: hangs loose/).check();
  await page.getByLabel(/Bed sensor: hangs loose/).check();
  await expect(notes.getByText(/^Nozzle sensor hangs in the air/)).toBeVisible();
  await expect(notes.getByText(/^Bed sensor hangs in the air/)).toBeVisible();
  await page.getByLabel(/Nozzle sensor: hangs loose/).uncheck();
  await page.getByLabel(/Bed sensor: hangs loose/).uncheck();
  await page.getByLabel(/Print: loose/).uncheck();
  await expect(notes.getByRole('listitem')).toHaveCount(1);
  expect(problems).toEqual([]);
});

test('no note is half behind the start panel', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', COMES);
  await page.getByRole('button', { name: 'Instruments' }).click();
  await page.getByRole('tab', { name: 'Faults' }).click();
  await page.getByLabel(/Bed sensor: hangs loose/).check();
  await page.locator('#dock').getByRole('button', { name: 'Close' }).click();
  const notes = page.locator('.alerts');
  const open = page.getByRole('button', { name: 'Real firmware' });
  for (const [width, height, beside] of [[1280, 720, true], [1024, 768, false], [768, 1024, false], [844, 390, false]] as const) {
    await page.setViewportSize({ width, height });
    await expect(notes).toBeVisible(COMES);
    await open.click();
    if (beside) {
      const [note, panel] = [(await notes.boundingBox())!, (await page.locator('#start').boundingBox())!];
      expect(note.x + note.width, `${width}x${height}`).toBeLessThanOrEqual(panel.x);
      await expect(notes).toBeVisible();
    } else await expect(notes).toBeHidden();
    await open.click();
  }
});

test('Escape shuts what lies over the picture after a click into it', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await page.setViewportSize({ width: 1280, height: 720 });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  const parts = [page.locator('#start'), page.locator('#extra'), page.locator('#dock')];
  for (const name of ['Instruments', 'Controls', 'Real firmware']) await page.getByRole('button', { name, exact: true }).click();
  await page.locator('#stage').focus();
  for (let shut = 0; shut <= parts.length; shut++) {
    for (const [i, part] of parts.entries()) await expect(part).toBeVisible({ visible: i >= shut });
    // The panel that was shut hands the keyboard to its button.
    await page.locator('#stage').focus();
    await page.keyboard.press('Escape');
  }

  // The same from a view and from the button of the instruments, which lie over nothing.
  for (const name of ['Display', 'Instruments']) {
    await page.getByRole('button', { name: 'Real firmware', exact: true }).click();
    await page.getByRole('button', { name, exact: true }).click();
    await page.keyboard.press('Escape');
    await expect(parts[0]!).toBeHidden();
  }
});

test('the scale of the thermal view and the alerts stand apart', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByRole('button', { name: 'Thermal view' }).click();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByRole('button', { name: 'Instruments' }).click();
  await page.getByRole('tab', { name: 'Faults' }).click();
  await page.getByLabel(/Print: loose/).check();
  const box = async (name: string) => (await page.locator(name).boundingBox())!;
  for (const size of [{ width: 1280, height: 720 }, { width: 1024, height: 768 }, { width: 820, height: 1180 }]) {
    await page.setViewportSize(size);
    await expect(page.locator('#legend')).toBeVisible();
    await expect(page.locator('.alerts')).toBeVisible();
    const [scale, notes, view] = [await box('#legend'), await box('.alerts'), await box('#view')];
    expect(notes.y).toBeGreaterThan(scale.y + scale.height);
    expect(scale.x + scale.width).toBeLessThan(view.x + view.width);
  }
});

test('the open controls of a phone leave the display of the printer free', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 844, height: 390 });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  // Where the display is with the printer beside and above the controls.
  for (const [width, height, x, y] of [[844, 390, 335, 87], [390, 844, 303, 148]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(500);
    await page.mouse.click(x, y, { delay: 60 });
    await expect(page.locator('#view')).toHaveAttribute('data-touch', /,up$/);
    await page.locator('#view').evaluate((e) => e.removeAttribute('data-touch'));
  }
  // In a close-up view the display moves to the middle of the free part.
  await page.setViewportSize({ width: 844, height: 390 });
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  await page.waitForTimeout(500);
  await page.mouse.click(140, 200, { delay: 60 });
  await expect(page.locator('#view')).toHaveAttribute('data-touch', /,up$/);
  // Its lower right corner without the controls, where the hint has been.
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.waitForTimeout(500);
  await page.locator('#view').evaluate((e) => e.removeAttribute('data-touch'));
  await page.mouse.click(535, 296, { delay: 60 });
  await expect(page.locator('#view')).toHaveAttribute('data-touch', /^7\d\d,4\d\d,up$/);
  const hint = (await page.locator('.hint').boundingBox())!;
  expect(hint.y + hint.height).toBeLessThan(90);
});

test('every control can be reached at 400 percent zoom on a screen of 1280x1024', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await page.setViewportSize({ width: 320, height: 256 });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  const wrong = () => page.evaluate(() => {
    const out: string[] = [];
    for (const e of document.querySelectorAll<HTMLElement>('.head button, .foot button, .foot select, .dock-head button')) {
      const box = e.getBoundingClientRect();
      if (!e.checkVisibility({ visibilityProperty: true }) || box.width === 0) continue;
      const name = e.getAttribute('aria-label') ?? e.innerText;
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      const top = document.elementFromPoint(x, y);
      // The tabs of the instruments scroll.
      if (e.matches('[role="tab"]')) continue;
      if (box.left < 0 || box.right > innerWidth) out.push(`${name} is outside`);
      else if (!top || !(e.contains(top) || top.contains(e))) out.push(`${name} is covered`);
    }
    return out;
  });
  expect(await wrong()).toEqual([]);
  await page.keyboard.press('Escape');
  expect(await wrong()).toEqual([]);
  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  await expect(page.locator('#dock')).toBeVisible();
  expect(await wrong()).toEqual([]);
});

test('on a phone the start panel and the controls do not lie over each other', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await page.setViewportSize({ width: 844, height: 390 });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  // As high as it is on a page with a machine.
  await page.addStyleTag({ content: '#start { min-height: 200px; }' });
  const [start, controls] = [page.locator('#start'), page.locator('#extra')];
  await page.getByRole('button', { name: 'Real firmware' }).click();
  await expect(start).toBeVisible();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await expect(controls).toBeVisible();
  await expect(start).toBeHidden();
  await expect(page.getByRole('button', { name: 'Real firmware' })).toHaveAttribute('aria-expanded', 'false');
  await page.getByRole('button', { name: 'Real firmware' }).click();
  await expect(start).toBeVisible();
  await expect(controls).toBeHidden();
});

for (const [width, height] of [[1366, 560], [390, 844], [844, 390]] as const) {
  test(`an open panel leaves the picture beside it whole at ${width}x${height}`, async ({ page }) => {
    test.setTimeout(SCENE_TIMEOUT);
    await page.setViewportSize({ width, height });
    await openIsolated(page, './');
    await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
    // Red shows where the browser leaves out the picture. The panel scrolls, as with a machine.
    await page.addStyleTag({ content: '#view { background: #f00 !important; } #start::after { content: ""; height: 900px; }' });
    const holes = async () => {
      const png = (await page.screenshot()).toString('base64');
      return page.evaluate(async (data) => {
        const picture = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
        const context = new OffscreenCanvas(picture.width, picture.height).getContext('2d')!;
        context.drawImage(picture, 0, 0);
        const { left, top, width: w, height: h } = document.querySelector('#view')!.getBoundingClientRect();
        const { data: dots } = context.getImageData(left, top + 1, w, h - 2);
        let red = 0;
        for (let i = 0; i < dots.length; i += 4) if (dots[i]! > 150 && dots[i + 1]! < 90 && dots[i + 2]! < 90) red++;
        return red;
      }, png);
    };
    // The printer has a few red dots of its own.
    const own = await holes();
    expect(own).toBeLessThan(200);
    for (const name of ['Real firmware', 'Controls']) {
      await page.getByRole('button', { name, exact: true }).click();
      await page.waitForTimeout(500);
      expect(await holes(), name).toBeLessThan(own + 200);
    }
  });
}

test('in the view "Display" neither alerts nor the open controls nor the hint lie over the display', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Instruments' }).click();
  await page.getByRole('tab', { name: 'Faults' }).click();
  for (const n of [/Nozzle heater: stuck/, /Nozzle sensor: hangs/, /Print: loose/, /X and Y axis/]) await page.getByLabel(n).check();
  await page.getByRole('button', { name: 'Instruments' }).click();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  await page.waitForTimeout(500);
  const box = async (name: string) => (await page.locator(name).boundingBox())!;
  const [view, notes, controls] = [await box('#view'), await box('.alerts'), await box('#extra')];
  // Two touches tell where the 800 by 480 dots of the display are on the page.
  const touch = async (x: number, y: number) => {
    await page.locator('#view').evaluate((e) => e.removeAttribute('data-touch'));
    await page.mouse.click(x, y, { delay: 60 });
    await expect(page.locator('#view')).toHaveAttribute('data-touch', /,up$/);
    const [dx, dy] = (await page.locator('#view').getAttribute('data-touch'))!.split(',').map(Number);
    return { x: dx!, y: dy! };
  };
  const display = async (x: number, y: number) => {
    const [a, b] = [await touch(x, y), await touch(x + 60, y - 60)];
    const [sx, sy] = [60 / (b.x - a.x), 60 / (a.y - b.y)];
    return { left: x - a.x * sx, right: x + (800 - a.x) * sx, top: y - a.y * sy, bottom: y + (480 - a.y) * sy };
  };
  const wide = await display((view.x + controls.x) / 2, view.y + view.height * 0.6);
  expect(wide.right).toBeLessThan(controls.x);
  expect(wide.left > notes.x + notes.width || wide.top > notes.y + notes.height).toBe(true);

  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  await page.setViewportSize({ width: 800, height: 600 });
  await page.waitForTimeout(500);
  const [small, hint] = [await box('#view'), await box('.hint')];
  // The glass has an edge of a few px in this view.
  expect((await display(small.x + small.width * 0.6, small.y + small.height * 0.6)).bottom + 6).toBeLessThan(hint.y);
});

test('all names of the instruments stand whole in one row', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  // The row starts at its left end, as with the first tab open.
  await page.getByRole('button', { name: 'Instruments' }).click();
  for (const size of [{ width: 320, height: 568 }, { width: 360, height: 640 }, { width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 844, height: 390 }, { width: 1366, height: 768 }]) {
    await page.setViewportSize(size);
    const cut = await page.getByRole('tablist').evaluate((row) => [...row.children].filter((e) => e.getBoundingClientRect().right > row.getBoundingClientRect().right + 0.5).map((e) => e.textContent));
    expect(cut, `${size.width}x${size.height}`).toEqual([]);
    const [row, close] = await Promise.all([page.getByRole('tablist'), page.locator('#dock').getByRole('button', { name: 'Close' })].map((l) => l.boundingBox()));
    expect(close!.x, `${size.width}x${size.height}`).toBeGreaterThanOrEqual(row!.x + row!.width);
    expect(close!.y + close!.height / 2).toBeCloseTo(row!.y + row!.height / 2, 0);
  }
  // Also where only a part of the name is shown.
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(page.getByRole('tab', { name: 'Memory map', exact: true })).toBeVisible();
});

test('the view "Display" shows the power button whole', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1024, height: 600 });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  const canvas = page.locator('#stage');
  const box = (await canvas.boundingBox())!;
  const isButton = async (x: number, y: number) => {
    await page.mouse.move(box.x + x * box.width, box.y + y * box.height);
    return (await canvas.getAttribute('title')) === 'Power button';
  };
  let row = 0;
  const find = async () => {
    for (let y = 0.1; y < 0.6; y += 0.05) for (let x = 0.7; x < 1; x += 0.03) if (await isButton(x, y)) return (row = y);
    return 0;
  };
  await expect.poll(find, { timeout: 40_000 }).toBeGreaterThan(0);
  expect(await isButton(0.99, row)).toBe(false);
});

test('the picture takes in an open lid and goes back when it shuts', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', COMES);
  const distance = async () => Number((await page.locator('#view').getAttribute('data-camera'))?.split(',')[2]);
  await expect.poll(distance).toBeGreaterThan(0);
  const shut = await distance();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  const lid = page.getByRole('button', { name: 'Lid open', exact: true });
  await lid.click();
  // The lid stands about two thirds of the printer's height above it.
  await expect.poll(distance, COMES).toBeGreaterThan(shut * 1.4);
  await lid.click();
  await expect.poll(async () => Math.abs((await distance()) - shut), COMES).toBeLessThan(2);
});

test('taken apart by the slider, the printer stays in the picture and its names stand in line', async ({ page }) => {
  test.setTimeout(SCENE_TIMEOUT);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  const [printer, exploded] = ['Printer', 'Exploded'].map((name) => page.getByRole('button', { name, exact: true })) as [Locator, Locator];
  const camera = () => page.locator('#view').getAttribute('data-camera');
  await expect.poll(camera).toMatch(/^-24\.0,9\.0,/);
  const near = await camera();
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  const slider = page.getByRole('slider', { name: 'Take apart' });
  await slider.fill('1');
  await expect(exploded).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(camera).not.toBe(near);
  const far = await camera();
  await slider.fill('0');
  await expect(printer).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(camera).toBe(near);

  // So near that most parts are outside, and have no name.
  await page.locator('#view canvas').focus();
  for (let i = 0; i < 4; i++) await page.keyboard.press('+');
  await slider.fill('1');
  await expect(page.locator('.callout:visible').first()).toBeVisible();
  await slider.fill('0');
  await exploded.click();
  await expect.poll(camera).toBe(far);
  await expect(page.getByText('Filament spool', { exact: true })).toBeVisible();
  const ends = await page.locator('.callout:visible').evaluateAll((all) =>
    all.map((e) => e.getBoundingClientRect()).filter((r) => r.right < 640).map((r) => Math.round(r.right)));
  expect(ends.length).toBeGreaterThan(8);
  expect(Math.max(...ends) - Math.min(...ends)).toBeLessThan(2);
});

test('the controls of the memory map take two rows on a small phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Instruments', exact: true }).click();
  await page.getByRole('tab', { name: 'Memory map' }).click();
  await expect(page.getByRole('button', { name: 'Zoom in' })).toBeVisible();
  const rows = await page.locator('.mm-bar :is(button, select)').evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().top)));
  expect(new Set(rows).size).toBe(2);

  await page.setViewportSize({ width: 320, height: 568 });
  const ranges = page.locator('.mm-set').filter({ hasText: 'Peripherals' });
  await expect(ranges).toBeVisible();
  expect(await ranges.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
});

test('an earlier layer can be looked at, and sound starts and stops', async ({ page, baseURL }) => {
  test.setTimeout(SCENE_TIMEOUT);
  const problems = watch(page, baseURL!);
  await page.addInitScript(() => {
    const Node = AudioWorkletNode;
    window.AudioWorkletNode = class extends Node {
      constructor(c: BaseAudioContext, name: string, o?: AudioWorkletNodeOptions) {
        super(c, name, o);
        this.addEventListener('processorerror', () => console.error(`${name} stopped`));
        Object.assign(window, { player: name });
      }
    };
  });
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
  await expect(page.getByText('Showing layer 3.')).toBeVisible();
  await expect(layer).toHaveAttribute('aria-valuetext', /^layer 3 of/);
  await layer.press('End');
  await expect(page.getByText('Showing layer')).toBeHidden();
  const sound = page.getByRole('button', { name: 'Sound' });
  await expect(sound).toHaveAttribute('aria-pressed', 'false');
  await sound.click();
  // The switch goes back by itself where a browser cannot play it.
  await expect.poll(() => page.evaluate(() => (window as { player?: string }).player), { timeout: 10_000 }).toBe('printer');
  await expect(sound).toHaveAttribute('aria-pressed', 'true');
  await sound.click();
  await expect(sound).toHaveAttribute('aria-pressed', 'false');
  expect(problems).toEqual([]);
});

test('where a browser cannot play the sound, its switch goes back', async ({ page, baseURL }) => {
  test.setTimeout(SCENE_TIMEOUT);
  const problems = watch(page, baseURL!);
  await page.addInitScript(() => {
    Object.defineProperty(BaseAudioContext.prototype, 'audioWorklet', { get: () => { Object.assign(window, { asked: true }); return undefined; } });
  });
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await page.getByRole('button', { name: 'Controls' }).click();
  const sound = page.getByRole('button', { name: 'Sound' });
  await sound.click();
  await expect.poll(() => page.evaluate(() => 'asked' in window)).toBe(true);
  await expect(sound).toHaveAttribute('aria-pressed', 'false');
  expect(problems).toEqual([]);
});

// The headless browser has no graphics card, so this is the software picture.
test('without a graphics card a click is handled within a second', async ({ page }) => {
  await openIsolated(page, './');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
  await expect(page.getByText('Simplified picture: this browser draws slowly.')).toBeVisible();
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
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  const hint = page.locator('#hint');
  await expect(hint).toBeVisible();
  // The open start panel would cover half of it.
  const start = page.getByRole('button', { name: 'Real firmware' });
  await start.click();
  await expect(hint).toBeHidden();
  await start.click();
  await expect(hint).toBeVisible();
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

  test('a tapped switch looks like its neighbours', async ({ page }) => {
    test.setTimeout(SCENE_TIMEOUT);
    await openIsolated(page, './');
    await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 20_000 });
    const border = (name: string) => page.getByRole('button', { name, exact: true }).evaluate((e) => getComputedStyle(e).borderTopColor);
    await page.getByRole('button', { name: 'Room lights', exact: true }).tap();
    await expect(page.getByRole('button', { name: 'Room lights', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(async () => (await border('Room lights')) === (await border('Sound'))).toBe(true);
  });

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

test('the bar of the loading page fills once, also when the server packs the model', async ({ page }) => {
  await page.route('**/*.glb', async (route) => {
    const response = await route.fetch();
    // As with a packed file: less than the page gets out of it.
    await route.fulfill({ response, headers: { ...response.headers(), 'content-length': '1000' } });
  });
  await page.addInitScript(() => {
    const seen: number[] = [];
    Object.assign(window, { seen });
    new MutationObserver(() => {
      const value = document.querySelector('#wait-bar')?.getAttribute('value');
      if (value != null) seen.push(Number(value));
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['value'] });
  });
  await page.goto('./');
  await expect(page.locator('body')).toHaveAttribute('data-ready', '1', { timeout: 25_000 });
  const seen = await page.evaluate(() => (window as unknown as { seen: number[] }).seen);
  expect(Math.max(...seen)).toBe(1);
});
