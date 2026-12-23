// A start whose files come late, in parts, or not at all. The loader, the
// machine and the panel are those of the page, the emulator's files are not.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { PICKER } from '../run.ts';

const open = (page: Page, name: string) => page.goto(`${PICKER.url}start.html?case=${name}&run=${randomUUID()}`);
/** The files are there, and the empty disk has been read. */
const read = (page: Page) => expect(page.locator('#said')).not.toBeEmpty({ timeout: 40_000 });

test.describe.configure({ timeout: 90_000 });

for (const [name, words] of [
  // The limit without a byte is 15 s.
  ['silent', /The emulator \(qemu-system-arm\.wasm\), from this computer: no data came for 1[56] seconds\. Trying again/],
  ['cut', /The emulator \(qemu-system-arm\.wasm\), from this computer: no data came for 1[56] seconds\. Trying again/],
  ['busy', /the server answered HTTP 503\. Trying again/],
] as const) {
  test(`a start goes on by itself: ${name}`, async ({ page }) => {
    const ranges: string[] = [];
    page.on('request', (r) => { if (r.url().endsWith('.wasm')) ranges.push(r.headers()['range'] ?? 'all'); });
    await open(page, name);
    await read(page);
    const said = await page.evaluate(() => (window as unknown as { words: string[] }).words);
    const trouble = said.findIndex((t) => words.test(t));
    expect(trouble, said.join('\n---\n')).toBeGreaterThanOrEqual(0);
    // The disk is not blamed for the emulator.
    expect(said.findIndex((t) => t.includes('Reading the disk'))).toBeGreaterThan(trouble);
    await expect(page.locator('#said')).not.toContainText('emulator');
    expect(ranges).toEqual(name === 'silent' ? ['all', 'all'] : name === 'cut' ? ['all', 'bytes=100000-'] : ['all', 'all', 'all']);
  });
}

test('a page that is older than its site asks to be loaded again', async ({ page }) => {
  await open(page, 'gone');
  await expect(page.getByRole('alert')).toContainText('The site was updated after this page was opened. Reload the page.', { timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Reload the page' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeHidden();
  // Nothing loads any more, and nothing says so.
  await expect(page.getByRole('heading')).toHaveText(/^The start waits for a file: /);
  await expect(page.locator('.boot-steps')).not.toContainText(/is starting|Loading the emulator|two minutes/);
});
