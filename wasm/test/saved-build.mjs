// A printer saved on the page of an earlier release, then the page of the next
// one at the same address. If that page still has the emulator of the earlier
// release, the printer goes on in it. If not, the page refuses the saved state
// in its own words, and the printer starts from the disk that was kept.
// Usage: node wasm/test/saved-build.mjs OLD NEXT ALONE PATH_OF_PLAYWRIGHT_CORE
//   Directories of built pages with their packs: the earlier release, the next
//   one with OLD in its "earlier", and the next one without it. The official
//   package comes from the public archive. SLOW=N: limits N times as long.
//   FIRMWARE=5.1.9: that version instead of 5.2.0.
// SPDX-License-Identifier: GPL-2.0-or-later
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join, normalize } from 'node:path';

const [oldSite, nextSite, aloneSite, core] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)(core);
const slow = Number(process.env.SLOW ?? 1);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml' };
/** The button of the emulated printer: the first releases called it a machine. */
const LIVE = /^(Real firmware|Live machine)/;
const firmware = process.env.FIRMWARE ?? '5.2.0';
let site = oldSite;
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
  const file = join(site, path.endsWith('/') ? `${path}index.html` : path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  const { size } = statSync(file);
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  res.writeHead(range ? 206 : 200, {
    'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache',
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', ...(range && { 'Content-Range': `bytes ${start}-${end}/${size}` }),
  });
  if (req.method === 'HEAD' || size === 0) res.end();
  else createReadStream(file, { start, end }).pipe(res);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}/`;

let failed = false;
const from = Date.now();
const check = (ok, what) => { failed ||= !ok; console.log(`${ok ? 'ok  ' : 'FAIL'} ${((Date.now() - from) / 1000).toFixed(0)} s: ${what}`); };
async function until(what, ok, normal) {
  const limit = normal * slow;
  for (const end = Date.now() + limit; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) if (await ok()) return check(true, what);
  throw new Error(`${what}: not within ${limit / 1000} s`);
}
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/chromium' });
const context = await browser.newContext();
const text = async (page) => (await page.locator('body').innerText()).replaceAll(/\s+/g, ' ');
const seconds = async (page) => {
  const m = /Its clock: (\d+):(\d+)/.exec(await page.locator('#source').textContent());
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
};
/** Of the page that was opened last. */
let emulators = [];
async function open() {
  emulators = [];
  const page = await context.newPage();
  page.setDefaultTimeout(60_000 * slow);
  page.on('response', (r) => { if (r.url().endsWith('/qemu-system-arm.wasm') && r.ok()) emulators.push(new URL(r.url()).pathname); });
  page.on('pageerror', (e) => check(false, `error on the page: ${e.message}`));
  await page.goto(url);
  await page.getByRole('button', { name: LIVE }).click();
  return page;
}
let page;
try {
  page = await open();
  await page.locator('#start select').first().selectOption(firmware);
  await page.getByRole('button', { name: /[Dd]ownload/ }).first().click();
  await page.getByRole('button', { name: 'Watch it start' }).click({ timeout: 240_000 * slow });
  await until('the printer of the earlier page starts, its clock is at 45 s', async () => await seconds(page) >= 45, 400_000);
  const save = page.getByRole('button', { name: /^(Save this machine|Save now)$/ });
  await until('it can be saved', async () => {
    // The panel closes by itself when the printer draws its first picture.
    if (await page.locator('#start').isHidden()) await page.getByRole('button', { name: 'Save or stop' }).click({ timeout: 2000 }).catch(() => {});
    return save.isVisible();
  }, 200_000);
  await save.click();
  await until('saved', async () => (await text(page)).includes('Saved at'), 90_000);
  const earlier = emulators.at(-1);
  await page.close();

  site = nextSite;
  page = await open();
  await until(`it offers the saved printer with firmware ${firmware}`, async () => (await text(page)).includes(`a printer with firmware ${firmware}, `), 60_000);
  await page.locator('#start .saved').getByRole('button', { name: 'Continue' }).click();
  await until('the next page goes on with the saved printer', async () => (await text(page)).includes('The saved printer goes on') || await seconds(page) >= 45, 180_000);
  check(!(await text(page)).includes('starts from power on'), 'it did not start from power on');
  check(emulators.length > 0 && emulators.every((e) => e === earlier), `in the emulator that saved it: ${emulators.join(', ')}`);
  const then = await seconds(page);
  check(then >= 45, `its clock goes on: ${then} s`);
  await until('it runs', async () => await seconds(page) > then + 2, 90_000);
  await page.close();

  site = aloneSite;
  page = await open();
  await until('without that emulator the page says that the state cannot go on', async () => (await text(page)).includes('It cannot go on: a saved state only runs in the emulator that saved it, and that one is no longer here. The disk of the printer does not need it, see below.'), 60_000);
  check(await page.getByRole('button', { name: 'Continue' }).isHidden(), 'and does not offer it');
  await page.getByRole('button', { name: 'Start this printer' }).click();
  await page.getByRole('button', { name: 'Watch it start' }).click({ timeout: 240_000 * slow });
  check(emulators.length > 0 && !emulators.includes(earlier), `the printer starts from its disk in the present emulator: ${emulators.join(', ')}`);
  await until('its clock starts again', async () => { const s = await seconds(page); return s > 0 && s < 40; }, 180_000);
  await until('its clock is at 45 s', async () => await seconds(page) >= 45, 400_000);
  check(!/stopped by itself|did not start/.test(await text(page)), 'no fault on the page');
} catch (e) {
  check(false, e.message);
  if (page) console.log(`     page: ${(await text(page).catch(() => '')).slice(0, 1500)}`);
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
