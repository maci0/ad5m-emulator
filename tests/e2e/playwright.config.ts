// Headless Chromium against the built site in dist/, served by vite preview
// in a directory ad5m-emulator/ as on GitHub Pages. run.ts chooses the ports.
// Set E2E_BASE_URL, with a trailing slash,
// to test a site that already runs.
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, firefox, webkit } from '@playwright/test';
import { MACHINE, PICKER, RESULTS_DIR, SITE } from './run.ts';

const external = process.env.E2E_BASE_URL;

const web = fileURLToPath(new URL('../../web', import.meta.url));

export default defineConfig({
  testDir: '.',
  outputDir: RESULTS_DIR,
  globalTeardown: './teardown.ts',
  timeout: 30_000,
  // A job in CI runs a third of the tests and ends after 20 minutes. All of them need more than 8 there.
  globalTimeout: process.env.CI ? 480_000 : 1_800_000,
  fullyParallel: true,
  // A CI runner has four CPUs, and software rendering takes them all.
  workers: process.env.CI ? 2 : 4,
  reporter: 'list',
  // CI keeps the trace of a failed test, see .github/workflows/ci.yml.
  use: { baseURL: external ?? SITE.url, trace: process.env.CI ? 'retain-on-failure' : 'off' },
  projects: [
    // The firmware source picker has a test page of its own, not on the site.
    { name: 'chromium', use: { browserName: 'chromium' }, testIgnore: external ? /picker|choice/ : [] },
    // One worker: Firefox can take 25 s to start on a busy host.
    ...(!external && existsSync(firefox.executablePath())
      ? [{ name: 'firefox', use: { browserName: 'firefox' as const }, testMatch: /picker\/.*\.spec/, workers: 1, timeout: 90_000, expect: { timeout: 20_000 } }]
      : []),
    ...(!external && existsSync(webkit.executablePath())
      ? [{ name: 'webkit', use: { browserName: 'webkit' as const }, testMatch: /picker\/sticks\.spec/, workers: 1, timeout: 90_000, expect: { timeout: 20_000 } }]
      : []),
  ],
  ...(external
    ? {}
    : {
        webServer: [
          // The lock is per project; run.ts keeps runs apart.
          {
            command: `node_modules/.bin/vite preview --base ${SITE.base} --host 127.0.0.1 --port ${SITE.port} --strictPort --bypass-lock`,
            cwd: web,
            url: SITE.url,
            reuseExistingServer: false,
            timeout: 120_000,
          },
          {
            command: 'node_modules/.bin/vite --config ../tests/e2e/picker/vite.config.ts --bypass-lock',
            cwd: web,
            url: PICKER.url,
            reuseExistingServer: false,
            timeout: 120_000,
          },
          {
            command: `node_modules/.bin/vite build --config ../tests/e2e/machine/vite.config.ts --logLevel error --bypass-lock && node_modules/.bin/vite preview --config ../tests/e2e/machine/vite.config.ts --base ${MACHINE.base} --host 127.0.0.1 --port ${MACHINE.port} --strictPort --bypass-lock`,
            cwd: web,
            env: { VITE_MACHINE: 'machine-000000000000/' },
            url: MACHINE.url,
            reuseExistingServer: false,
            timeout: 120_000,
          },
        ],
      }),
});
