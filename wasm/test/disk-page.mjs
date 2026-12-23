// The lasting disk on the built page, as a visitor meets it: a second tab, a
// save and what comes after it, no room, the way back to the recording, the
// closed tab and the reset.
// Usage: node wasm/test/disk-page.mjs chromium|firefox URL DISK PATH_OF_PLAYWRIGHT_CORE [PART]
//   DISK is a raw eMMC image, opened as the visitor's own. PART is one of
//   tabs, save, full, restart, private, all. `full` needs Chromium, which can
//   limit the storage. `private` is only run by its name: Firefox refuses to store there.
// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [name, url, disk, core, part = 'all'] = process.argv.slice(2);
const type = createRequire(import.meta.url)(core)[name];
const profile = mkdtempSync(join(fileURLToPath(new URL('../../.scratch', import.meta.url)), 'browser-'));
const LIMIT = 90_000;
let failed = false;
const from = Date.now();
const check = (ok, what) => { failed ||= !ok; console.log(`${ok ? 'ok  ' : 'FAIL'} ${((Date.now() - from) / 1000).toFixed(0)} s: ${what}`); };
const options = name === 'chromium' ? { executablePath: process.env.CHROME ?? '/usr/bin/chromium' } : {};
const context = part === 'private' ? await (await type.launch(options)).newContext() : await type.launchPersistentContext(profile, options);

async function open() {
  const page = await context.newPage();
  page.on('pageerror', (e) => check(false, `error on the page: ${e.message}`));
  await page.goto(url);
  await page.getByRole('button', { name: /^Real firmware/ }).click({ timeout: LIMIT });
  await page.locator('#start .source-picker input[type=file]').last().waitFor({ state: 'attached', timeout: LIMIT });
  return page;
}
const text = async (page) => (await page.locator('#start').innerText()).replaceAll(/\s+/g, ' ');
async function start(page, saved = false) {
  await page.locator(`#start ${saved ? '.saved' : '.source-picker'} input[type=file]`).last().setInputFiles(disk);
}
const files = (page) => page.evaluate(async () => {
  const out = {};
  try {
    const all = await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks');
    for await (const [id, dir] of all) for await (const [n, f] of dir) out[`${id.slice(0, 8)}/${n}`] = (await f.getFile()).size;
  } catch { /* none */ }
  return out;
});
const total = (sizes) => Object.values(sizes).reduce((a, b) => a + b, 0);
async function until(what, ok, limit = LIMIT) {
  for (const end = Date.now() + limit; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) if (await ok()) return check(true, what);
  check(false, `${what}: not within ${limit / 1000} s`);
}
const own = (page) => page.locator('#source').textContent();
/** The buttons that the page fills. */
const filled = (page) => page.locator('#start .go:visible').evaluateAll((all) => all.filter((e) => {
  const probe = document.body.appendChild(document.createElement('i'));
  probe.style.color = 'var(--accent)';
  const accent = getComputedStyle(probe).color;
  probe.remove();
  return getComputedStyle(e, e.localName === 'input' ? '::file-selector-button' : null).backgroundColor === accent;
}).map((e) => e.closest('label, button').textContent));
async function shown(page) {
  await page.getByRole('button', { name: 'Watch it start' }).waitFor({ timeout: LIMIT });
  check((await text(page)).startsWith('The machine is starting'), 'the panel begins with the start');
  check((await filled(page)).join() === 'Watch it start', 'one button is filled: Watch it start');
  await page.getByRole('button', { name: 'Watch it start' }).click();
  if (await page.locator('#start').isHidden()) await page.locator('[aria-controls="start"]').click();
}

try {
  const page = await open();
  await start(page);
  await shown(page);
  if (part === 'private') {
    const kept = await page.evaluate(() => navigator.storage.getDirectory().then(() => true, () => false));
    const says = await text(page);
    check(says.includes(kept ? 'A private window forgets it' : 'This window does not let the page store anything'), `private, storage ${kept ? 'until it closes' : 'refused'}: the page says so`);
    await until('the machine runs', async () => /clock: 0:(0[3-9]|[1-5])/.test(await own(page)));
    await context.browser().close();
    rmSync(profile, { recursive: true, force: true });
    process.exit(failed ? 1 : 0);
  }
  check((await text(page)).includes('is kept in this browser by itself'), 'the running printer says that its disk is kept');

  if (part === 'tabs' || part === 'all') {
    const second = await open();
    await start(second);
    await until('a second tab is refused', async () => /^The machine did not start .*already runs in another tab/.test(await text(second)));
    check((await filled(second)).join() === 'Choose the source again', 'one button is filled: the choice of a source');
    check(await second.locator('#source-about').isHidden(), 'nothing covers the reason');
    await second.close();
  }
  await until('what the printer writes is stored', async () => total(await files(page)) > 200_000);

  if (part === 'full' || part === 'all') {
    const cdp = await context.newCDPSession(page);
    const origin = new URL(url).origin;
    await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1000 });
    const alert = page.getByText('The printer stands still');
    await until('no room: the page says so', () => alert.isVisible());
    const held = await own(page);
    await new Promise((r) => setTimeout(r, 6000));
    const before = await own(page);
    await new Promise((r) => setTimeout(r, 6000));
    check(before.match(/clock: (\S+)/)?.[1] === (await own(page)).match(/clock: (\S+)/)?.[1], `its clock stands: ${held}`);
    await page.getByRole('button', { name: 'Try again' }).click();
    await new Promise((r) => setTimeout(r, 1000));
    check(await alert.isVisible(), 'still no room: the notice stays');
    await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    await page.getByRole('button', { name: 'Try again' }).click();
    await until('with room it goes on', async () => !(await alert.isVisible()) && (await own(page)).match(/clock: (\S+)/)?.[1] !== before.match(/clock: (\S+)/)?.[1]);
  }

  if (part === 'restart' || part === 'all') {
    await until('it draws', async () => (await text(page)).includes('Klipper has set up') && await page.locator('.boot-steps li[data-done]').count() >= 3, 3 * LIMIT);
    await page.getByRole('button', { name: 'Controls', exact: true }).click();
    await page.getByRole('button', { name: 'Restart the printer' }).click();
    await until('after a restart the start is followed again', async () => await page.locator('.boot-steps li[data-done]').count() < 3);
    await until('it draws again', async () => await page.locator('.boot-steps li[data-done]').count() >= 3, 3 * LIMIT);
  }

  if (part === 'save' || part === 'all') {
    await until('Klipper has the boards', async () => await page.getByRole('button', { name: 'Save this machine' }).isVisible(), 3 * LIMIT);
    check(/^Save this printer .*Share this printer .*USB stick .*The disk of this printer .*Real firmware The firmware of your image runs\. .*Stop and choose another source .*The machine has started/.test(await text(page)),
      'once it runs: save, share, stick, disk, stop, and the start last');
    const wide = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 568 });
    check(await page.locator('.tag[aria-pressed="true"]').evaluate((e) => e.scrollWidth <= e.clientWidth), 'on 320 px the header names the source in full');
    await page.setViewportSize(wide);
    await page.getByRole('button', { name: 'Save this machine' }).click();
    await until('saved', async () => (await text(page)).includes('Saved at'));
    const size = total(await files(page));
    await until('it writes more', async () => total(await files(page)) > size);
  }

  // Back to what the page shows without the firmware.
  const other = page.getByRole('button', { name: /^(Recording|Simulated run)/ });
  const question = page.locator('#source-quit');
  await other.click();
  check((await question.innerText()).includes('Its disk stays in this browser.'), 'the way back asks before the printer is switched off');
  await question.getByRole('button', { name: 'Keep it running' }).click();
  check(await question.isHidden() && await other.getAttribute('aria-pressed') === 'false', 'the answer can be no');
  await other.click();
  await question.getByRole('button', { name: 'Switch it off' }).click();
  await until('switched off, without another question', async () => await other.getAttribute('aria-pressed') === 'true' && await page.locator('.choice').isHidden() && await page.locator('#start').isHidden());

  await page.close();
  const next = await open();
  await until('the next visit names the printer and its changes', async () => /Your printers The printer with your own image has changes on its disk: last used on .* MB/.test(await text(next)));
  if (part === 'save' || part === 'all') {
    await until('the saved machine says what continuing costs', async () => (await text(next)).includes('what was written or installed after it is lost'));
    check((await filled(next)).join() === 'Choose the same image again', 'one button is filled: the way back to the saved machine');
    await start(next, true);
    await until('it goes on from the save', async () => (await text(next)).includes('The saved machine goes on'));
    await next.close();
  }
  const last = part === 'save' || part === 'all' ? await open() : next;
  // Twice, as an impatient visitor does.
  await last.getByRole('button', { name: 'Reset to factory state' }).evaluate((b) => { b.click(); b.click(); });
  await last.locator('.saved .question').first().waitFor({ timeout: LIMIT });
  await new Promise((r) => setTimeout(r, 500));
  check(await last.locator('.saved .question').count() === 1, 'two clicks ask one question');
  const asked = await last.locator('.saved .question').innerText();
  check(/Delete everything .* own image .*\sMB, last used on .*\?/.test(asked), `the question: ${asked.split('\n')[0]}`);
  await last.getByRole('button', { name: 'Delete the changes' }).click();
  await until('after the reset nothing is left', async () => total(await files(last)) === 0 && !(await text(last)).includes('Continue where'));
  check((await text(last)).includes('your own image is back to that image'), 'the page says so');
  await start(last);
  await shown(last);
  check((await text(last)).includes('nothing yet') || total(await files(last)) < 2_000_000, 'the printer starts with its first disk');
} catch (e) {
  check(false, String(e).slice(0, 600));
}
await context.close();
rmSync(profile, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
