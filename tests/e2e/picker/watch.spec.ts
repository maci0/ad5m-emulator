// The header and the start panel while a machine starts, for a visitor with a
// keyboard.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, type Page, test } from '@playwright/test';
import { Ad5mBootStage } from '../../../web/src/twin/layout.gen.ts';
import { small } from '../../../web/src/disk/test-image';
import { PICKER } from '../run.ts';

for (const [name, show] of [
  ['the visitor watches it start', null],
  ['the printer shows its first picture', Ad5mBootStage.AD5M_STAGE_UI],
] as const) {
  test(`the focus goes to the header when the start panel closes: ${name}`, async ({ page }) => {
    await page.goto(`${PICKER.url}watch.html`);
    const real = page.getByRole('button', { name: /^Real firmware/ });
    await real.press('Enter');
    const watch = page.getByRole('button', { name: 'Watch it start' });
    if (show === null) await watch.press('Enter');
    else {
      await watch.focus();
      await page.evaluate((s) => (window as unknown as { stage(s: number): void }).stage(s), show);
    }
    await expect(page.locator('#start')).toHaveAttribute('hidden');
    await expect(real).toBeFocused();
  });
}

test('a saved printer that is switched off is not one that starts, and can be saved', async ({ page }) => {
  await page.goto(`${PICKER.url}watch.html?off`);
  const real = page.getByRole('button', { name: /^Real firmware/ });
  await expect(real).toContainText('switched off');
  await real.press('Enter');
  const panel = page.locator('#start');
  await expect(panel.getByRole('heading', { name: 'The printer is switched off' })).toBeVisible();
  await expect(panel).toContainText('Its power button starts it again.');
  // This page has no style for it.
  await expect(panel.locator('section', { hasText: 'Save this printer' })).not.toHaveAttribute('hidden');
  await expect(panel.locator('.boot-steps ol')).toHaveAttribute('hidden');
});

test('the start panel does not say that the firmware of a printer that has switched itself off runs', async ({ page }) => {
  // Any other answer is asked for again for 15 s.
  await page.route('**/recipe.json', (r) => r.fulfill({ status: 404 }));
  await page.goto(`${PICKER.url}watch.html?choose`);
  await page.getByRole('button', { name: /^Real firmware/ }).press('Enter');
  const panel = page.locator('#start');
  await panel.getByLabel('eMMC image').setInputFiles({ name: 'mine.img', mimeType: 'application/octet-stream', buffer: small() });
  const line = panel.locator('.source-picker .sp-view p').first();
  await expect(line).toHaveText('The firmware of your image is starting.');
  await page.evaluate((s) => (window as unknown as { stage(s: number): void }).stage(s), Ad5mBootStage.AD5M_STAGE_KLIPPER);
  await page.evaluate(() => (window as unknown as { switchOff(): void }).switchOff());
  await expect(line).toHaveText('The printer with your image is switched off.');
});

interface Stand { stage(s: number): void; end(digest: string): void; stop(why: string): void; note(): string | null }
const call = <K extends keyof Stand>(page: Page, name: K, ...args: Parameters<Stand[K]>) =>
  page.evaluate(([n, a]) => (window as unknown as Record<string, (...a: unknown[]) => unknown>)[n]!(...a), [name, args] as const);
const CUT = 'The run of the link did not reach its end';
/** For a screen reader, beside the header. */
const line = (page: Page) => page.locator('p.sr[role="status"]').first();

for (const [name, digest, text] of [
  ['the same', 'd', 'This is exactly the state of the link: memory, processors and devices were compared.'],
  ['another', 'e', 'This is not the state of the link. The run came out differently on this computer, so what you see may differ from what was shared.'],
] as const) {
  test(`the run of a link that ends in ${name} state is told so`, async ({ page }) => {
    await page.goto(`${PICKER.url}watch.html?link`);
    await expect(line(page)).toHaveText('Repeating the run of the link. The printer takes no input until it is done.');
    await call(page, 'end', digest);
    await expect(line(page)).toHaveText(text);
    await expect.poll(() => call(page, 'note')).toBe(text);
    await expect(page.locator('.ended.stopped')).toHaveAttribute('hidden');
  });
}

for (const [name, link] of [['a link', true], ['no link', false]] as const) {
  test(`an emulator that ends before its first picture, with ${name}`, async ({ page }) => {
    await page.route('**/recipe.json', (r) => r.fulfill({ status: 404 }));
    await page.goto(`${PICKER.url}watch.html?choose${link ? '-link' : ''}`);
    await page.getByRole('button', { name: /^Real firmware/ }).press('Enter');
    const panel = page.locator('#start');
    await panel.getByLabel('eMMC image').setInputFiles({ name: 'mine.img', mimeType: 'application/octet-stream', buffer: small() });
    // Offered only after start(), which would overwrite an earlier end of the stand-in. This page has no style for "hidden".
    await expect(panel.getByRole('button', { name: 'Watch it start' })).not.toHaveAttribute('hidden');
    await call(page, 'stop', 'The emulator stopped by itself: stand-in');
    await expect(panel.getByRole('heading', { name: 'The printer did not start' })).toBeVisible();
    const more = `${CUT}, so the state that was shared cannot be shown.`;
    await expect(panel).toContainText(`The emulator stopped by itself: stand-in.${link ? ` ${more}` : ''}`);
    if (link) await expect(line(page)).toHaveText(more);
    else await expect(page.locator('body')).not.toContainText(CUT);
  });

  test(`an emulator that ends after its first picture, with ${name}`, async ({ page }) => {
    await page.goto(`${PICKER.url}watch.html${link ? '?link' : ''}`);
    await call(page, 'stage', Ad5mBootStage.AD5M_STAGE_UI);
    await expect(page.getByRole('button', { name: /^Real firmware/ })).toHaveAttribute('aria-pressed', 'true');
    await call(page, 'stop', 'The emulator stopped by itself: stand-in');
    const more = `${CUT}, so this is not the state that was shared.`;
    await expect(page.locator('.ended.stopped')).toHaveText(`The emulator stopped by itself: stand-in. ${link ? `${more} ` : ''}This is the last picture.`);
    if (link) await expect(line(page)).toHaveText(more);
    else await expect(page.locator('body')).not.toContainText(CUT);
  });
}

test('an emulator that ends after the run of a link was repeated has reached that state', async ({ page }) => {
  await page.goto(`${PICKER.url}watch.html?link`);
  await call(page, 'end', 'd');
  await expect(line(page)).toContainText('exactly the state');
  await expect(page.getByRole('button', { name: /^Real firmware/ })).toHaveAttribute('aria-pressed', 'true');
  await call(page, 'stop', 'The emulator stopped by itself: stand-in');
  await expect(page.locator('.ended.stopped')).toHaveText('The emulator stopped by itself: stand-in. This is the last picture.');
});
