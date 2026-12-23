// startMachine with a shell script in the place of QEMU.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AD5M_TWIN_MAGIC } from './layout.ts';
import { startMachine } from './machine.ts';

const SCRATCH = resolve(import.meta.dir, '../../.scratch');

test('waits for the header of the twin region, not only for its file', async () => {
  mkdirSync(SCRATCH, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH, 'machinetest-'));
  try {
    const at = (name: string) => join(dir, name);
    const image = Buffer.alloc(200 * 1024);
    image.write('eGON.BT0', 128 * 1024 + 4, 'latin1');
    writeFileSync(at('image'), image);
    const magic = Buffer.alloc(4);
    magic.writeUInt32LE(AD5M_TWIN_MAGIC);
    writeFileSync(at('header'), magic);
    writeFileSync(at('qemu-img'), '#!/bin/sh\n', { mode: 0o755 });
    // The files are there first, the header half a second later.
    writeFileSync(at('qemu-system-arm'), `#!/bin/sh
cd '${dir}'; head -c 4096 /dev/zero > twin.bin; : > qmp; : > console
sleep 0.5; : > written; cat header > twin.bin; exec sleep 20
`, { mode: 0o755 });
    const machine = await startMachine({ image: at('image'), dir, qemu: at('qemu-system-arm'), boot: 'flash', iap: '', icount: 'off' });
    try {
      expect(existsSync(at('written'))).toBe(true);
    } finally {
      await machine.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
