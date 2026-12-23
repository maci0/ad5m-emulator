// Removes what one run leaves behind: the picker server's cache, the site with
// a machine, and the directory for failure artefacts if it is empty.
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync, readdirSync, rmSync } from 'node:fs';
import { CACHE_DIR, MACHINE_DIR, RESULTS_DIR } from './run.ts';

export default function teardown(): void {
  for (const dir of [CACHE_DIR, MACHINE_DIR]) rmSync(dir, { recursive: true, force: true });
  if (existsSync(RESULTS_DIR) && readdirSync(RESULTS_DIR).every((f) => f === '.last-run.json')) rmSync(RESULTS_DIR, { recursive: true });
}
