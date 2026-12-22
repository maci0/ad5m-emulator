// Headless Chromium against the built site in dist/, served by vite preview
// below /ad5m-emulator/ as on GitHub Pages.
// Set E2E_BASE_URL, with a trailing slash,
// to test a site that already runs.
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, firefox } from '@playwright/test';

const external = process.env.E2E_BASE_URL;
const local = 'http://127.0.0.1:4187/ad5m-emulator/';

const web = fileURLToPath(new URL('../../web', import.meta.url));

export default defineConfig({
  testDir: '.',
  outputDir: '../../.scratch/e2e-results',
  timeout: 30_000,
  globalTimeout: 110_000,
  fullyParallel: true,
  workers: 4,
  reporter: 'list',
  use: { baseURL: external ?? local },
  projects: [
    // The firmware source picker has a test page of its own, not on the site.
    { name: 'chromium', use: { browserName: 'chromium' }, testIgnore: external ? /picker/ : [] },
    // One worker: Firefox can take 25 s to start on a busy host.
    ...(!external && existsSync(firefox.executablePath())
      ? [{ name: 'firefox', use: { browserName: 'firefox' as const }, testMatch: /picker\.spec/, workers: 1, timeout: 90_000, expect: { timeout: 20_000 } }]
      : []),
  ],
  ...(external
    ? {}
    : {
        webServer: [
          {
            command: 'node_modules/.bin/vite preview --base /ad5m-emulator/ --host 127.0.0.1 --port 4187 --strictPort',
            cwd: web,
            url: local,
            reuseExistingServer: false,
            timeout: 20_000,
          },
          {
            command: 'node_modules/.bin/vite --config ../tests/e2e/picker/vite.config.ts',
            cwd: web,
            url: 'http://127.0.0.1:4188/',
            reuseExistingServer: false,
            timeout: 20_000,
          },
        ],
      }),
});
