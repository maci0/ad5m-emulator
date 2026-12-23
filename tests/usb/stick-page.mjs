// A stock update on the built page, as a visitor does it: choose the package,
// switch the printer on, wait for the install, pull the stick, "Restart the
// printer", wait for Klipper. Run by hand, it takes about ten minutes or more.
// Usage: node tests/usb/stick-page.mjs URL DISK PACKAGE OUT_DIR PATH_OF_PLAYWRIGHT_CORE
//   The page is built with VITE_MACHINE=./qemu/. DISK is a raw eMMC image.
//   OUT_DIR gets a picture per step. All of it holds vendor bytes: .scratch.
// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadavg } from 'node:os';
import { basename, join } from 'node:path';

const [url, disk, pack, out, core] = process.argv.slice(2);
if (!core) throw new Error('usage: stick-page.mjs URL DISK PACKAGE OUT_DIR PLAYWRIGHT_CORE');
const { chromium } = createRequire(import.meta.url)(core);
mkdirSync(out, { recursive: true });
const profile = join(out, 'browser');
rmSync(profile, { recursive: true, force: true });
const context = await chromium.launchPersistentContext(profile, {
  executablePath: process.env.CHROME ?? '/usr/bin/chromium', viewport: { width: 1280, height: 900 },
});
const from = Date.now();
let shots = 0;
let failed = false;
const page = await context.newPage();
const say = (ok, what) => {
  failed ||= !ok;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${((Date.now() - from) / 1000).toFixed(0)} s, load ${loadavg()[0].toFixed(0)}: ${what}`);
};
const step = async (what) => {
  await page.screenshot({ path: join(out, `${++shots}.png`) });
  say(true, what);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ok, seconds) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) if (await ok()) return step(what);
  await step(what);
  throw new Error(`${what}: not within ${seconds} s`);
}
const done = () => page.locator('.boot-steps li[data-done]').count();
const stored = () => page.evaluate(async () => {
  let n = 0;
  try {
    const all = await (await navigator.storage.getDirectory()).getDirectoryHandle('ad5m-disks');
    for await (const [, dir] of all) for await (const [, f] of dir) n += (await f.getFile()).size;
  } catch { /* nothing yet */ }
  return n;
});

try {
  page.on('pageerror', (e) => say(false, `error on the page: ${e.message}`));
  await page.goto(url);
  await page.getByRole('button', { name: /^Real firmware/ }).click({ timeout: 90_000 });
  const stick = page.locator('#start .stick');
  await stick.getByRole('button', { name: 'Files on the stick' }).click();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add files' }).click()]);
  await chooser.setFiles(pack);
  await stick.getByRole('button', { name: 'USB stick in' }).click();
  await until(`the page names ${basename(pack)}`, async () => (await stick.innerText()).includes(basename(pack)), 30);
  console.log(`     ${(await stick.locator('.why').innerText()).trim()}`);
  await page.locator('#start .source-picker input[type=file]').last().setInputFiles(disk);
  const watch = page.getByRole('button', { name: 'Watch it start' });
  await watch.click({ timeout: 90_000 });
  await until('the installer writes', async () => await stored() > 50e6, 600);
  let last = 0;
  let since = Date.now();
  await until('nothing is written for 90 s', async () => {
    const n = await stored();
    if (n - last > 500_000) [last, since] = [n, Date.now()];
    return Date.now() - since > 90_000;
  }, 1500);
  console.log(`     ${(last / 1e6).toFixed(0)} MB stored`);
  await page.getByRole('button', { name: 'Controls', exact: true }).click();
  const tools = page.locator('#extra');
  await tools.getByRole('button', { name: 'USB stick in' }).click();
  await until('the stick is out', async () => await tools.getByRole('button', { name: 'USB stick in' }).getAttribute('aria-pressed') === 'false', 20);
  const before = await done();
  await tools.getByRole('button', { name: 'Restart the printer' }).click();
  await until(`the start begins again (${before} steps before)`, async () => await done() < 3, 60);
  await until('Klipper has the boards', async () => /Stage\s+Klipper/.test(await page.locator('body').innerText()), 1500);
} catch (e) {
  say(false, String(e).slice(0, 400));
}
await context.close();
rmSync(profile, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
