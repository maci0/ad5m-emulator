// tools/local.ts as one executable, made by scripts/build-local.sh. The built
// page, the list of published files and the licences are inside. It runs the
// machine natively if a qemu-system-arm stands beside it, as in the archive of
// scripts/build-bundle.sh, else in the browser.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { cacheDir, run } from './local.ts';

const inside = join(import.meta.dir, '../build/local-app');
const beside = dirname(process.execPath);
/** For the program itself, which starts the bridge of the native machine as a process of its own. */
const BRIDGE = '--bridge';

// flock and setpriv start QEMU. An empty environment names no place for them.
process.env['PATH'] ||= '/usr/local/bin:/usr/bin:/bin';

if (process.argv[2] === '--licences') {
  // A pager that ends early closes the pipe.
  process.stdout.on('error', () => process.exit(0));
  process.stdout.write(readFileSync(join(inside, 'licences.txt')));
} else if (process.argv[2] === BRIDGE) {
  process.argv.splice(2, 1);
  await import('./bridge/bridge.ts');
} else {
  await run({
    command: 'ad5m-emulator', list: join(inside, 'published-packs.json'), site: join(inside, 'site'),
    dir: cacheDir(process.env['XDG_CACHE_HOME'], homedir()),
    qemu: join(beside, 'qemu-system-arm'), beside, bridge: [BRIDGE],
  });
}
