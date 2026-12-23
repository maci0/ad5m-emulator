// A machine saved on an earlier build of the page, then the page of this one at
// the same address: the state is refused in the page's own words, and the
// printer starts from power on instead, with the disk that was kept.
// Usage: node wasm/test/saved-build.mjs OLD_SITE NEW_SITE PATH_OF_PLAYWRIGHT_CORE
//   Both are directories of built pages with a firmware pack. The official
//   package comes from the public archive. SLOW=N: limits N times as long.
// SPDX-License-Identifier: GPL-2.0-or-later
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join, normalize } from 'node:path';

const [oldSite, newSite, core] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)(core);
const slow = Number(process.env.SLOW ?? 1);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml' };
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
async function open() {
  const page = await context.newPage();
  page.setDefaultTimeout(60_000 * slow);
  page.on('response', (r) => { if (r.url().endsWith('/qemu-system-arm.wasm') && r.ok()) console.log(`     emulator: ${new URL(r.url()).pathname}`); });
  page.on('pageerror', (e) => check(false, `error on the page: ${e.message}`));
  await page.goto(url);
  await page.getByRole('button', { name: /^Real firmware/ }).click();
  return page;
}
let page;
try {
  page = await open();
  await page.getByRole('button', { name: /[Dd]ownload/ }).first().click();
  await page.getByRole('button', { name: 'Watch it start' }).click({ timeout: 240_000 * slow });
  await until('the printer of the earlier page starts, its clock is at 45 s', async () => await seconds(page) >= 45, 400_000);
  if (await page.locator('#start').isHidden()) await page.getByRole('button', { name: /^Real firmware/ }).click();
  await page.getByRole('button', { name: /^(Save this machine|Save now)$/ }).click();
  await until('saved', async () => (await text(page)).includes('Saved at'), 90_000);
  await page.close();

  site = newSite;
  page = await open();
  const saved = page.locator('#start .saved');
  await saved.first().waitFor();
  console.log(`     offered: ${(await saved.allInnerTexts()).join(' | ').replaceAll(/\s+/g, ' ')}`);
  await saved.getByRole('button', { name: /^(Continue|Start it|Start)/ }).first().click();
  await until('the page says that the state does not fit', async () => (await text(page)).includes('The saved state belongs to another image or to an earlier version of this page, so the printer starts from power on.'), 180_000);
  await until('its clock starts again', async () => { const s = await seconds(page); return s > 0 && s < 40; }, 180_000);
  await until('it starts from its disk, its clock is at 45 s', async () => await seconds(page) >= 45, 400_000);
  check(!/stopped by itself|did not start/.test(await text(page)), 'no fault on the page');
} catch (e) {
  check(false, e.message);
  if (page) console.log(`     page: ${(await text(page).catch(() => '')).slice(0, 1500)}`);
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
