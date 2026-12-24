// Makes the factory disk of a published firmware in DIR, with the program's own
// code: recipe and base pack from the release, the update from its public
// archive. Prints the path of the disk.
// Usage: bun scripts/port/disk.ts DIR [VERSION]
// DIR holds files of FlashForge afterwards: no artifact, no cache.
// SPDX-License-Identifier: GPL-2.0-or-later

import { resolve } from 'node:path';
import { getDisk, getFiles, openSource } from '../../tools/local.ts';

const [dir, version = '5.2.0'] = process.argv.slice(2);
if (!dir) throw new Error('usage: disk.ts DIR [VERSION]');
console.log(await getDisk(await getFiles(openSource(), version, resolve(dir)), resolve(dir)));
