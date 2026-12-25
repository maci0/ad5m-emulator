// Installs packages from a USB stick in the full machine. Run by hand.
//
// IMAGE comes from tools/image/build-disk.ts and is not written; WORK_DIR gets
// the changed disk (disk.qcow2), the console and a picture per step. Vendor bytes
// stay there, so keep it in .scratch.
//
// For each PACKAGE, as a visitor does it: the stick goes in, the printer is
// switched on, installs, and comes to rest; the stick is pulled, the power is
// cut, and the printer starts until Klipper has both controllers. A stock
// package lets that start flash both controllers and restart by itself. An empty
// file named REMOVE_MOD is Forge-X's way to remove it.
//
// "Comes to rest" is a picture that stands still for 40 virtual seconds. Look at
// the pictures: a red one of an installer that gave up stands still too.
//
// printer.ts has the variables, files.ts the tools it needs.
// SPDX-License-Identifier: GPL-2.0-or-later

import { basename, join, resolve } from 'node:path';
import { run, UsageError } from '../../tools/image/args.ts';
import { newDirectory } from './files.ts';
import { overlay, packageStick, Printer } from './printer.ts';

await run('usage: bun tests/usb/install.ts IMAGE WORK_DIR PACKAGE...', async ([image, dir, ...packages]) => {
  if (!image || !dir || !packages.length) throw new UsageError('three or more arguments');
  const work = newDirectory(dir);
  const disk = join(work, 'disk.qcow2');
  overlay(resolve(image), disk);
  const sticks = packages.map((file, i) => {
    const stick = join(work, `stick${i}.img`);
    packageStick(file, stick);
    return { name: basename(file), stick };
  });

  let ok = false;
  const p = await Printer.open(work, disk);
  try {
    for (const [i, { name, stick }] of sticks.entries()) {
      await p.plug(stick);
      if (i === 0) await p.qmp.call('cont');
      else await p.twin.command('RESET');
      await p.rest();
      await p.report(`${name}, installed`);
      await p.pull();
      await p.twin.command('RESET');
      await p.klipper();
      await p.report(`${name}, started`);
    }
    ok = true;
  } catch (e) {
    console.log(`FAIL ${e instanceof Error ? e.message : String(e)}; console: ${work}/console.log`);
    if (p.qemu.exitCode === null && p.qemu.signalCode === null) await p.report('state at the failure');
  } finally {
    await p.close();
  }
  return ok ? 0 : 1;
});
