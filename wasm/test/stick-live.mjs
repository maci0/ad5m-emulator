// The printer writes to the USB stick on the built page, as a visitor sees it:
// what it wrote is listed once the stick is out, and downloads whole.
// Usage: node wasm/test/stick-live.mjs chromium|firefox URL DISK PATH_OF_PLAYWRIGHT_CORE [write|erase|restart]
//   DISK is a raw eMMC image whose root account has no password, opened as the
//   visitor's own. `erase` instead saves the printer, continues it on a new page,
//   trims its eMMC there, and then starts the printer from its disk alone.
//   `restart` takes a version such as 5.1.9 for DISK, whose package comes from the
//   public archive: home screen, stick in and out, restart, home screen.
//   STOPS=1 expects the emulator to stop at the erase, as builds up to 509362f8 do.
// SPDX-License-Identifier: GPL-2.0-or-later
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [name, url, disk, core, part = 'write'] = process.argv.slice(2);
if (!core) throw new Error('usage: stick-live.mjs chromium|firefox URL DISK PLAYWRIGHT_CORE [write|erase|restart]');
const type = createRequire(import.meta.url)(core)[name];
const profile = mkdtempSync(join(fileURLToPath(new URL('../../.scratch', import.meta.url)), 'browser-'));
const LIMIT = 90_000;
let failed = false;
const from = Date.now();
const check = (ok, what) => { failed ||= !ok; console.log(`${ok ? 'ok  ' : 'FAIL'} ${((Date.now() - from) / 1000).toFixed(0)} s, load ${loadavg()[0].toFixed(0)}: ${what}`); return ok; };
const context = await type.launchPersistentContext(profile, { acceptDownloads: true, viewport: { width: 1400, height: 1000 },
  ...(name === 'chromium' ? { executablePath: process.env.CHROME ?? '/usr/bin/chromium' } : {}) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ok, limit = LIMIT) {
  for (const end = Date.now() + limit; Date.now() < end; await sleep(300)) if (await ok()) return check(true, what);
  throw new Error(`${what}: not within ${limit / 1000} s`);
}
/** Disk packs that the page loaded. */
const packs = new Set();
async function open() {
  const page = await context.newPage();
  // An emulator that stops is an error on the page too.
  page.on('pageerror', (e) => { if (process.env.STOPS !== '1') check(false, `error on the page: ${e.message}`); });
  page.on('response', (r) => { const m = /\/firmware\/([^/]+)\/base\.pack/.exec(r.url()); if (m && r.ok()) packs.add(m[1]); });
  await page.goto(url);
  await page.getByRole('button', { name: /^Real firmware/ }).click({ timeout: LIMIT });
  return page;
}
const start = (page, saved) => page.locator(`#start ${saved ? '.saved' : '.source-picker'} input[type=file]`).last().setInputFiles(disk);
const text = async (page) => (await page.locator('body').innerText()).replaceAll(/\s+/g, ' ');
const screen = async (page) => (await page.locator('.xterm-rows').innerText()).replaceAll('\u00a0', ' ');
async function tab(page, label) {
  const instruments = page.getByRole('button', { name: 'Instruments', exact: true });
  if (await instruments.getAttribute('aria-expanded') !== 'true' && !await page.getByRole('tab', { name: label }).isVisible()) await instruments.click();
  await page.getByRole('tab', { name: label }).click();
}
let commands = 0;
/** Runs a command in the console and returns what the terminal shows after it. */
async function shell(page, command, limit = LIMIT) {
  const mark = `D${++commands}E`;
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type(`clear; ${command}; echo D""${commands}E\n`);
  let seen = '';
  await until(`console: ${command.slice(0, 60)}`, async () => (seen = await screen(page)).split('\n').some((l) => l.trim() === mark), limit);
  return seen;
}
async function login(page) {
  await tab(page, 'Console');
  await page.locator('.xterm-helper-textarea').waitFor({ state: 'attached' });
  await until('the console asks for a login', async () => {
    // The question may have passed before the terminal was there.
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.press('Enter');
    await sleep(1500);
    return /login: *$/m.test((await screen(page)).trimEnd());
  }, 4 * LIMIT);
  await page.keyboard.type('root\n');
  await until('root shell', async () => {
    if (/# *$/.test((await screen(page)).trimEnd())) return true;
    // What the printer's program writes can stand behind the prompt.
    await sleep(1500);
    await page.keyboard.press('Enter');
    return false;
  }, 2 * LIMIT);
  await shell(page, 'dmesg -n 1');
}
async function begin(page) {
  await start(page, false);
  await page.getByRole('button', { name: 'Watch it start' }).click({ timeout: LIMIT });
}
const boards = (page) => until('Klipper has the boards', async () => await page.locator('.boot-steps li[data-done]').count() >= 4, 5 * LIMIT);

const parts = {
  async write(page) {
    await begin(page);
    await login(page);
    await tab(page, 'USB stick');
    const region = page.getByRole('region', { name: 'USB stick' });
    const plugged = region.getByRole('button', { name: 'Plugged in' });
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), region.getByRole('button', { name: 'Add files' }).click()]);
    await chooser.setFiles({ name: 'from-me.txt', mimeType: 'text/plain', buffer: Buffer.from('by the visitor') });
    await until('the file is listed', async () => await region.locator('tbody tr').count() === 1);
    await plugged.click();
    await until('the stick is in', async () => await plugged.getAttribute('aria-pressed') === 'true');
    await tab(page, 'Console');
    await shell(page, 'for i in 1 2 3 4 5 6 7 8; do [ -b /dev/sda1 ] && break; sleep 1; done; mkdir -p /tmp/m; mount -t vfat -o codepage=936,iocharset=utf8 /dev/sda1 /tmp/m');
    const seen = await shell(page, 'cat /tmp/m/from-me.txt; echo; mkdir /tmp/m/logs; seq 1 200000 > /tmp/m/logs/Count.txt; echo hello > /tmp/m/printer.txt; rm /tmp/m/from-me.txt; sync; md5sum /tmp/m/logs/Count.txt');
    check(seen.includes('by the visitor'), 'the guest reads the file of the visitor');
    await tab(page, 'USB stick');
    await plugged.click();
    const answer = region.getByRole('button', { name: 'Take it out' });
    await until('the stick is out', async () => { if (await answer.isVisible()) await answer.click(); return await plugged.getAttribute('aria-pressed') === 'false'; });
    await until('what the printer wrote is listed', async () => { const t = await region.locator('tbody').innerText(); return /printer\.txt/.test(t) && /logs/.test(t) && !/from-me/.test(t); });
    console.log(`     ${(await region.innerText()).replaceAll(/\s+/g, ' ').slice(0, 400)}`);
    await region.getByRole('button', { name: 'Open the folder logs' }).click();
    await region.getByRole('checkbox', { name: 'Choose Count.txt' }).check();
    const [file] = await Promise.all([page.waitForEvent('download'), region.getByRole('button', { name: 'Download' }).click()]);
    const want = Array.from({ length: 200_000 }, (_, i) => `${i + 1}\n`).join('');
    const sum = createHash('md5').update(want).digest('hex');
    check(readFileSync(await file.path(), 'latin1') === want && seen.includes(sum), 'its file of 1.3 MB downloads whole');
    await page.reload();
    await page.getByRole('button', { name: /^Real firmware/ }).click({ timeout: LIMIT });
    await until('after a reload the stick still has it', async () => /2 (files|things|entries)|printer\.txt/.test(await text(page)));
  },

  async restart(page) {
    const version = page.locator('#start select').first();
    await version.waitFor({ timeout: LIMIT });
    await version.selectOption(disk);
    await page.locator('#start').getByRole('button', { name: /[Dd]ownload|Start with/ }).first().click({ timeout: LIMIT });
    await page.getByRole('button', { name: 'Watch it start' }).click({ timeout: 4 * LIMIT });
    const done = () => page.locator('.boot-steps li[data-done]').count();
    const home = async (what) => {
      await until(`${what} start is through`, async () => await done() >= 4, 5 * LIMIT);
      // The display draws its home screen some seconds after Klipper has the boards.
      await sleep(45_000);
      await page.screenshot({ path: join(profile, '..', `stick-live-${disk}-${what}.png`) });
    };
    await home('first');
    check(packs.size === 1 && [...packs][0].startsWith(`${disk}-`), `the disk is made from ${[...packs].join(', ')}`);
    await tab(page, 'USB stick');
    const region = page.getByRole('region', { name: 'USB stick' });
    const plugged = region.getByRole('button', { name: 'Plugged in' });
    for (const on of ['true', 'false', 'true', 'false']) {
      await plugged.click();
      const answer = region.getByRole('button', { name: 'Take it out' });
      await until(`stick ${on === 'true' ? 'in' : 'out'}`, async () => { if (await answer.isVisible()) await answer.click(); return await plugged.getAttribute('aria-pressed') === on; });
      await sleep(4000);
    }
    await page.getByRole('button', { name: 'Controls', exact: true }).click();
    const before = await done();
    await page.getByRole('button', { name: 'Restart the printer' }).click();
    await until(`the start begins again (${before} steps before)`, async () => await done() < 3);
    await home('second');
  },

  async erase(page) {
    const stops = process.env.STOPS === '1';
    await begin(page);
    await login(page);
    await boards(page);
    if (await page.locator('#start').isHidden()) await page.locator('[aria-controls="start"]').click();
    await page.getByRole('button', { name: 'Save now' }).click({ timeout: LIMIT });
    await until('saved', async () => (await text(page)).includes('Saved at'));
    await page.close();
    const next = await open();
    await start(next, true);
    await until('it goes on from the save', async () => (await next.locator('#start').textContent()).includes('The saved printer goes on'));
    await tab(next, 'Console');
    await next.locator('.xterm-helper-textarea').waitFor({ state: 'attached' });
    await shell(next, 'dd if=/dev/urandom of=/data/kept bs=1M count=5 2>/dev/null; md5sum /data/kept > /data/kept.md5; sync');
    const erase = `/opt/Python-3.7.11/bin/python3.7 -c "import os,fcntl,struct;fcntl.ioctl(os.open('/data',0),0xC0185879,bytearray(struct.pack('<QQQ',0,2**63,0)))"`;
    if (stops) {
      await next.locator('.xterm-helper-textarea').focus();
      await next.keyboard.type(`${erase}\n`);
      await until('the emulator stops at the erase, and the page says so', async () => /stopped by itself/.test(await text(next)));
      console.log(`     ${/[^.]*stopped by itself.{0,400}/.exec(await text(next))?.[0]}`);
    } else {
      await shell(next, erase);
      await next.close();
    }
    const last = stops && process.env.SAME === '1' ? next : await open();
    if (last === next) {
      if (await last.locator('#start').isHidden()) await last.locator('[aria-controls="start"]').click();
      await last.getByRole('button', { name: /another firmware/ }).first().click();
      await last.locator('#start .source-picker input[type=file]').last().waitFor({ state: 'attached', timeout: LIMIT });
    } else if (stops) await next.close();
    await begin(last);
    await login(last);
    const kept = await shell(last, 'md5sum -c /data/kept.md5; dmesg | grep -ciE "ext4.*error|corrupt"');
    check(/kept: OK/.test(kept) && /^0\s*$/m.test(kept), 'started from its disk alone: what was synced is there, no error of the file system');
    await boards(last);
  },
};

const page = await open();
try {
  await parts[part](page);
} catch (e) {
  check(false, String(e).slice(0, 600));
  const pages = context.pages();
  await pages.at(-1)?.screenshot({ path: join(profile, '..', `stick-live-${part}.png`) }).catch(() => {});
}
await context.close();
rmSync(profile, { recursive: true, force: true });
console.log(failed ? 'FAIL' : 'PASS');
process.exit(failed ? 1 : 0);
