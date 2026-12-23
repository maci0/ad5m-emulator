// The site as it is with a machine, for ../choice.spec.ts. There is no emulator
// behind it: a start gets as far as its download. This server isolates the page
// itself, so that a test can answer the page's requests in place of a service
// worker.
// SPDX-License-Identifier: GPL-2.0-or-later

import { fileURLToPath } from 'node:url';
import site from '../../../web/vite.config.ts';
import { MACHINE_DIR } from '../run.ts';

export default {
  ...site,
  root: fileURLToPath(new URL('../../../web', import.meta.url)),
  build: { ...site.build, outDir: MACHINE_DIR },
  preview: { headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } },
};
