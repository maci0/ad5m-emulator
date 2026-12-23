// Opens a page in Playwright's Firefox or WebKit with a profile of its own (a
// private session has no OPFS in WebKit) and prints what the browser writes to
// its console. Ends with its standard input.
// Usage: node wasm/test/browser.mjs firefox|webkit URL PATH_OF_PLAYWRIGHT_CORE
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
const profile = mkdtempSync(join(profiles, 'browser-'));
const context = await type.launchPersistentContext(profile);
const page = await context.newPage();
console.log(`${name} ${await page.evaluate(() => navigator.userAgent)}`);
page.on('console', (m) => console.log(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
process.stdin.resume();
process.stdin.on('end', async () => {
  await context.close();
  rmSync(profile, { recursive: true, force: true });
  process.exit(0);
});
await page.goto(url);
