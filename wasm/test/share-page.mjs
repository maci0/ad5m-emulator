// A link to a machine on the built page: one browser starts the official
// firmware, touches the display and makes a link; another one, with nothing
// stored, opens it. Then links that were changed: to another digest, and to an
// emulator and a disk that the site does not have. Each must be told.
// Usage: node wasm/test/share-page.mjs chromium|firefox URL PATH_OF_PLAYWRIGHT_CORE [LINK]
//   The firmware package comes from the public archive. With LINK only that
//   is opened, for example one of an earlier build whose directory the site
//   still has. AT=SECONDS of the printer's clock at which the link is made.
//   SLOW=N: limits N times as long.
//   SAVED=SECONDS: the machine is saved there and continued on a new page. It
//   starts without translated code. TB=MIB: the first browser has a buffer of
//   that size for it, which then fills at other times than in the second one.
// SPDX-License-Identifier: GPL-2.0-or-later
import { createRequire } from 'node:module';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const [name, url, core, given] = process.argv.slice(2);
const type = createRequire(import.meta.url)(core)[name];
const at = Number(process.env.AT ?? 60);
const savedAt = Number(process.env.SAVED ?? 0);
const slow = Number(process.env.SLOW ?? 1);
let failed = false;
const from = Date.now();
const check = (ok, what) => { failed ||= !ok; console.log(`${ok ? 'ok  ' : 'FAIL'} ${((Date.now() - from) / 1000).toFixed(0)} s: ${what}`); return ok; };
async function until(what, ok, normal) {
  const limit = normal * slow;
  for (const end = Date.now() + limit; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) if (await ok()) return check(true, what);
  return check(false, `${what}: not within ${limit / 1000} s`);
}
const browser = await type.launch(name === 'chromium' ? { executablePath: process.env.CHROME ?? '/usr/bin/chromium' } : {});
async function open(address, tb) {
  const context = await browser.newContext();
  // The page checks the hash of the script and then runs it from a Blob.
  if (tb) await context.addInitScript((mib) => {
    globalThis.Blob = class extends Blob {
      constructor(parts, options) {
        const args = 'arguments_=Module["arguments"]';
        const js = options?.type === 'text/javascript' && parts?.[0] instanceof ArrayBuffer ? new TextDecoder().decode(parts[0]) : '';
        super(js.includes(args) ? [js.replace(args, `arguments_=[...Module["arguments"],"-accel","tcg,tb-size=${mib}"]`)] : parts, options);
        if (js.includes(args)) console.info('code buffer limited');
      }
    };
  }, Number(tb));
  const page = await context.newPage();
  page.setDefaultTimeout(30_000 * slow);
  page.on('response', (r) => { if (r.url().endsWith('/qemu-system-arm.wasm') && r.ok()) console.log(`     emulator: ${new URL(r.url()).pathname}`); });
  page.on('pageerror', (e) => check(false, `error on the page: ${e.message}`));
  let limited = false;
  page.on('console', (m) => { if (m.text() === 'code buffer limited') { limited = true; console.log(`     code buffer: ${tb} MiB`); } });
  await page.goto(address);
  page.limited = () => !tb || limited;
  return page;
}
const text = async (page) => (await page.locator('body').innerText()).replaceAll(/\s+/g, ' ');
const seconds = async (page) => {
  const m = /Its clock: (\d+):(\d+)/.exec(await page.locator('#source').textContent());
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
};

/** Opens the link in a browser of its own and returns what the page says of the outcome. */
async function follow(link) {
  const page = await open(link);
  const go = page.getByRole('button', { name: 'Open this printer' });
  await go.waitFor({ timeout: 90_000 * slow });
  const colours = await page.locator('#start .go:visible').evaluateAll((all) => all.map((e) => `${e.textContent}: ${getComputedStyle(e).backgroundColor}`));
  check(colours.length === 2 && new Set(colours.map((c) => c.split(': ')[1])).size === 2, `only the button of the link is filled: ${colours.join(', ')}`);
  console.log(`     ${(await page.locator('#start .saved').first().innerText()).replaceAll(/\s+/g, ' ')}`);
  await go.click();
  await until('it repeats the run', async () => /Repeating the run of the link: \d+:\d\d of/.test(await text(page)), 120_000);
  await until('it arrives', async () => /This is (exactly|not) the state of the link/.test(await text(page)), 400_000);
  const said = await text(page);
  const then = await seconds(page);
  await until('the machine goes on', async () => await seconds(page) > then + 2, 90_000);
  await page.getByRole('button', { name: 'Close this note' }).click();
  await until('the note can be closed', async () => await page.locator('.alerts').isHidden(), 5000);
  await page.context().close();
  return said.includes('This is exactly the state of the link');
}

try {
  let link = given;
  if (!link) {
    let page = await open(url, process.env.TB);
    await page.getByRole('button', { name: /^Real firmware/ }).click({ timeout: 90_000 * slow });
    await page.getByRole('button', { name: /[Dd]ownload/ }).first().click({ timeout: 90_000 * slow });
    await page.getByRole('button', { name: 'Watch it start' }).click({ timeout: 240_000 * slow });
    check(page.limited(), 'the code buffer is as asked');
    if (savedAt) {
      await until(`its clock is at ${savedAt} s`, async () => await seconds(page) >= savedAt, 400_000);
      if (await page.locator('#start').isHidden()) await page.getByRole('button', { name: /^Real firmware/ }).click();
      await page.getByRole('button', { name: 'Save now' }).click({ timeout: 90_000 * slow });
      await until('saved', async () => (await text(page)).includes('Saved at'), 90_000);
      const next = await page.context().newPage();
      await page.close();
      page = next;
      page.on('pageerror', (e) => check(false, `error on the page: ${e.message}`));
      await page.goto(url);
      await page.getByRole('button', { name: /^Real firmware/ }).click({ timeout: 90_000 * slow });
      await page.locator('#start .saved').getByRole('button', { name: 'Continue', exact: true }).click({ timeout: 90_000 * slow });
      await until('it goes on from the save', async () => await seconds(page) > savedAt, 90_000);
    }
    await until(`its clock is at ${at} s`, async () => await seconds(page) >= at, 400_000);
    if (await page.locator('#start').isHidden()) await page.locator('[aria-controls="start"]').click();
    await page.getByRole('button', { name: 'Copy link to this state' }).click();
    const field = page.getByLabel('Link to this state');
    await field.waitFor({ timeout: 60_000 * slow });
    link = await field.inputValue();
    check(link.includes('#state='), `a link of ${link.length} characters`);
    console.log(`     ${link}`);
    await page.context().close();
  }
  check(await follow(link), 'the second browser reaches exactly the state of the link');
  if (!given) {
    const raw = inflateRawSync(Buffer.from(link.split('#state=')[1], 'base64url'));
    // Places of the first format. The second has a byte with flags before them.
    const changed = (at) => {
      const other = Buffer.from(raw);
      if (raw[0] === 2) at++;
      other[at] ^= 1;
      return `${link.split('#')[0]}#state=${deflateRawSync(other).toString('base64url')}`;
    };
    // The names of the emulator and of the disk start at bytes 1 and 7, the digest at 24.
    for (const [byte, what] of [[1, 'emulator'], [7, 'printer disk']]) {
      const page = await open(changed(byte));
      await until(`a link to another ${what} is refused`, async () => (await text(page)).includes('that is no longer here') && (await text(page)).includes(what), 60_000);
      check(await page.getByRole('button', { name: 'Open this printer' }).isHidden(), 'it cannot be opened');
      await page.context().close();
    }
    check(!await follow(changed(24)), 'a link with another digest is told');
  }
} catch (e) {
  check(false, String(e).slice(0, 600));
}
await browser.close();
process.exit(failed ? 1 : 0);
