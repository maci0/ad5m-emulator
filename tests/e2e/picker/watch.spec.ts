// The header and the start panel while a machine starts, for a visitor with a
// keyboard.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from '@playwright/test';
import { Ad5mBootStage } from '../../../web/src/twin/layout.gen.ts';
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
