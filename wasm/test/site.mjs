// The built page in Playwright's browsers, served without isolation headers as
// on GitHub Pages: the service worker must isolate it, the real firmware must be
// offered, and a browser that lacks a feature must be told before any download.
// Usage: node wasm/test/site.mjs firefox|webkit|chromium URL PATH_OF_PLAYWRIGHT_CORE
// SPDX-License-Identifier: GPL-2.0-or-later
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [name, url, core] = process.argv.slice(2);
// The temporary directory of the host can be in memory. In a container there is no repository.
const scratch = fileURLToPath(new URL('../../.scratch', import.meta.url));
const profiles = existsSync(scratch) ? scratch : tmpdir();
const type = createRequire(import.meta.url)(core)[name];
let failed = false;
const check = (ok, what) => { failed ||= !ok; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}`); };

for (const lacking of [false, true]) {
  const profile = mkdtempSync(join(profiles, 'browser-'));
  const context = await type.launchPersistentContext(profile);
  if (lacking) {
    // As an older browser: no module with return_call (opcode 18) is valid.
    await context.addInitScript(() => {
      const real = WebAssembly.validate;
      WebAssembly.validate = (b) => !new Uint8Array(b).includes(18) && real(b);
    });
  }
  const page = await context.newPage();
  const machine = [];
  page.on('request', (r) => { if (/\/qemu\/|archive\.org|\.img|\.zip/.test(r.url())) machine.push(r.url()); });
  let warnings = 0;
  page.on('console', (m) => {
    if (m.type() === 'warning') warnings++;
    if (m.type() === 'error') check(false, `on the console: ${m.text().slice(0, 300)}`);
  });
  page.on('pageerror', (e) => check(false, `error on the page: ${e.message}`));
  await page.goto(url);
  const isolated = await page.waitForFunction(() => window.crossOriginIsolated, undefined, { timeout: 40_000 }).then(() => true, () => false);
  if (!lacking) check(isolated, 'isolated through the service worker');
  await page.waitForLoadState('load');
  await page.getByRole('button', { name: 'Real firmware' }).click({ timeout: 40_000 });
  const text = (await page.locator('#start').innerText()).replaceAll(/\s+/g, ' ');
  const refused = text.includes('cannot run in this browser');
  check(refused === lacking, `${lacking ? 'without tail calls' : 'as it is'}: ${text.slice(0, 260)}`);
  check(machine.length === 0, `nothing of the machine was downloaded before the choice (${machine.length} requests)`);
  if (warnings) console.log(`     ${warnings} warnings on the console`);
  await context.close();
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
