// Takes what the controllers run out of the disk of disk.ts in DIR, and fetches
// the bootloader of the head from the release. Prints the three paths as
// start.ts --mcus wants them.
// Usage: bun scripts/port/controllers.ts DIR [VERSION]
// DIR holds files of FlashForge afterwards: no artifact, no cache.
// SPDX-License-Identifier: GPL-2.0-or-later

import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getMachine, openSource } from '../../tools/local.ts';
import { readBootFiles } from '../../web/src/vm/boot-files.ts';

const [given, version = '5.2.0'] = process.argv.slice(2);
if (!given) throw new Error('usage: controllers.ts DIR [VERSION]');
const dir = resolve(given);
await getMachine(openSource(), ['bootloader'], dir);
const disk = Bun.file(join(dir, `disk-${version}.img`));
const { controllers } = await readBootFiles({
  read: async (at: number, length: number) => new Uint8Array(await disk.slice(at, at + length).arrayBuffer()),
});
if (!controllers) throw new Error('no controller files on this disk');
writeFileSync(join(dir, 'mainboard.bin'), controllers.mainboard);
writeFileSync(join(dir, 'eboard.hex'), controllers.eboard);
console.log(['mainboard.bin', 'eboard.hex', 'eboard_iap_64k.bin'].map((f) => join(dir, f)).join(','));
