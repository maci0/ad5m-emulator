// tools/local.ts as one executable, made by scripts/build-local.sh. The built
// page, the list of published files and the licences are inside. It downloads
// the native QEMU of its system, or runs QEMU in the browser where there is none.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SYSTEM } from './bridge/system.ts';
import { run } from './local.ts';
import { readNativeParts, systemName } from './native.ts';
import { placesOf } from './places.ts';
import { movedToTerminal } from './terminal.ts';
import { version } from './package.json' with { type: 'json' };

const inside = join(import.meta.dir, '../build/local-app');
/** For the program itself, which starts the bridge of the native machine as a process of its own. */
const BRIDGE = '--bridge';
const command = 'ad5m-emulator';
const system = systemName();

// flock and setpriv start QEMU. An empty environment names no place for them.
if (SYSTEM !== 'windows') process.env['PATH'] ||= '/usr/local/bin:/usr/bin:/bin';

if (process.argv[2] === '--licences') {
  // A pager that ends early closes the pipe.
  process.stdout.on('error', () => process.exit(0));
  for (const name of ['licences.txt', 'licences-parts.txt']) process.stdout.write(readFileSync(join(inside, name)));
} else if (process.argv[2] === BRIDGE) {
  process.argv.splice(2, 1);
  await import('./bridge/bridge.ts');
} else if (!movedToTerminal()) {
  await run({
    command, list: join(inside, 'published-packs.json'), site: join(inside, 'site'),
    ...placesOf(SYSTEM, process.env, homedir()),
    native: readNativeParts(join(inside, 'native-parts.json'), system), bridge: [BRIDGE],
    program: {
      command, version, path: process.execPath, asset: `${command}-${system}${process.platform === 'win32' ? '.exe' : ''}`,
      // The variable is for the trial of a release before it is published, see docs/base-pack.md.
      releases: process.env['AD5M_RELEASES'] || 'https://github.com/maci0/ad5m-emulator/releases',
    },
  });
}
