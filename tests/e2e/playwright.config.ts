// Headless Chromium against the built site in dist/, served by vite preview
// below /ad5m-emulator/ as on GitHub Pages.
// Set E2E_BASE_URL, with a trailing slash,
// to test a site that already runs.
// SPDX-License-Identifier: GPL-2.0-or-later

import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const external = process.env.E2E_BASE_URL;
const local = 'http://127.0.0.1:4187/ad5m-emulator/';

export default defineConfig({
  testDir: '.',
  outputDir: '../../.scratch/e2e-results',
  timeout: 30_000,
  globalTimeout: 110_000,
  fullyParallel: true,
  workers: 4,
  reporter: 'list',
  use: { baseURL: external ?? local },
  ...(external
    ? {}
    : {
        webServer: {
          command: 'node_modules/.bin/vite preview --base /ad5m-emulator/ --host 127.0.0.1 --port 4187 --strictPort',
          cwd: fileURLToPath(new URL('../../web', import.meta.url)),
          url: local,
          reuseExistingServer: false,
          timeout: 20_000,
        },
      }),
});
