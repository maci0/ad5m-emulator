// tools/local.ts as one executable, made by scripts/build-local.sh. The built
// page, the list of published files and the licences are inside.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cacheDir, run } from './local.ts';

const inside = join(import.meta.dir, '../build/local-app');

if (process.argv[2] === '--licences') {
  // A pager that ends early closes the pipe.
  process.stdout.on('error', () => process.exit(0));
  process.stdout.write(readFileSync(join(inside, 'licences.txt')));
} else {
  await run({
    command: 'ad5m-emulator', list: join(inside, 'published-packs.json'), site: join(inside, 'site'),
    dir: cacheDir(process.env['XDG_CACHE_HOME'], homedir()),
  });
}
