// Installs Forge-X from a USB stick and keeps the disk. Run by hand.
//
// As a visitor does it: one start of the official software, stick in, restart,
// install, stick out, restart, first start of Forge-X. WORK_DIR gets disk.qcow2 on
// top of IMAGE, the console and a picture per step. IMAGE is not written and has
// to stay where it is. MACHINE and QEMU_ARGS are as in trial.ts. session.ts has
// the variables, tests/usb/files.ts the tools it needs.
// SPDX-License-Identifier: GPL-2.0-or-later

import { join, resolve } from 'node:path';
import { run, UsageError } from '../../tools/image/args.ts';
import { newDirectory } from '../usb/files.ts';
import { packageStick } from '../usb/printer.ts';
import { onTop, session } from './session.ts';

await run('usage: bun tests/tuning/forge.ts IMAGE WORK_DIR PACKAGE [MACHINE [QEMU_ARGS...]]', async ([image, dir, file, machine, ...args]) => {
  if (!image || !dir || !file) throw new UsageError('three or more arguments');
  const work = newDirectory(dir);
  const stick = join(work, 'stick.img');
  onTop(resolve(image), 'raw', join(work, 'disk.qcow2'));
  packageStick(file, stick);
  await session(work, machine, args, async (s) => {
    const p = s.printer;
    await p.klipper();
    await p.report('official software');
    await p.plug(stick);
    await s.reset();
    const last = await p.rest();
    await p.report('installed');
    console.log(`the display last changed at ${last.toFixed(0)} s`);
    await p.pull();
    await s.reset();
    await s.login(400);
    await p.report('login');
    await p.sleep(150);
    await p.report('first start');
    console.log((await s.sh('cat /opt/config/mod/version.txt; free; sync')).text);
    await p.sleep(5);
  });
  return 0;
});
