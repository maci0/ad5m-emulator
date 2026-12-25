// The full machine with the stock kernel and a root shell of the image on its
// console, without the stock UI: init=/bin/sh, so no controller boards and no
// klippy take part. AD5M_DISK is the image, opened with a temporary overlay.
// Needs mtools.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Ad5mInput } from '../../web/src/twin/layout.gen.ts';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { type Answer, Console } from '../lib/console.ts';
import { DISK, QEMU } from '../lib/paths.ts';
import { type Json, Qmp } from '../lib/qmp.ts';
import { Twin } from '../lib/twin.ts';
import { until } from '../lib/wait.ts';
import { fromImage } from './files.ts';

export const available = existsSync(QEMU) && DISK !== undefined;

/** mountDev() in firmwareExe */
export const MOUNT = 'mount -t vfat -o codepage=936,iocharset=utf8 /dev/sda1 /media';

/** `image` is a file here, `plugged` puts it into the port. */
export async function setStick(qmp: Qmp, property: string, value: Json): Promise<void> {
  await qmp.call('qom-set', { path: '/machine/usb-stick', property, value });
}

export class Machine {
  private constructor(private readonly qemu: Child, readonly trace: string, readonly qmp: Qmp, readonly twin: Twin, readonly con: Console) {}

  /** `dir` gets the kernel, the sockets and trace.log. */
  static async open(dir: string, ...args: string[]): Promise<Machine> {
    if (!DISK) throw new Error('AD5M_DISK is not set');
    const [kernel, dtb] = fromImage(DISK, dir, 'uImage', 'sunxi.dtb') as [string, string];
    const at = (name: string): string => join(dir, name);
    for (const name of ['qmp', 'con', 'twin']) rmSync(at(name), { force: true });
    const qemu = start([
      QEMU, '-M', `ad5m,twin=${at('twin')}`, '-display', 'none', '-nic', 'none', '-kernel', kernel, '-dtb', dtb,
      '-drive', `if=sd,index=0,format=raw,snapshot=on,file=${DISK}`,
      '-append', 'console=ttyS3,115200 loglevel=4 root=/dev/mmcblk0p6 init=/bin/sh clk_ignore_unused cma=16M',
      '-serial', `unix:${at('con')},server=on,wait=off`, '-qmp', `unix:${at('qmp')},server=on,wait=off`,
      '-trace', 'usb_ohci_start', '-trace', 'usb_ohci_stop', '-trace', 'usb_ehci_state', ...args,
      // Unlike a -D file, stderr is not buffered.
    ], { stderr: Bun.file(at('trace.log')) });
    try {
      const alive = mustRun(qemu);
      const qmp = await Qmp.open(at('qmp'), 20, alive);
      const twin = await Twin.open(at('twin'), 10, alive);
      const machine = new Machine(qemu, at('trace.log'), qmp, twin, await Console.open(at('con'), undefined, alive));
      await machine.con.shell();
      await machine.sh('mount -t proc p /proc; mount -t sysfs s /sys; mount -t devtmpfs d /dev; mount -t tmpfs t /tmp; dmesg -n 1');
      return machine;
    } catch (e) {
      await stop(qemu);
      throw e;
    }
  }

  async close(): Promise<void> {
    await stop(this.qemu);
  }

  run(command: string, seconds?: number): Promise<Answer> {
    return this.con.run(command, seconds);
  }

  /** What a command prints that must succeed. */
  async sh(command: string, seconds?: number): Promise<string> {
    const { status, text } = await this.run(command, seconds);
    assert.equal(status, 0, `${command}: ${text}`);
    return text;
  }

  /** Until the shell finds `condition` true. */
  async wait(condition: string, seconds = 20): Promise<void> {
    const { status } = await this.run(`n=0; until ${condition}; do n=$((n+1)); [ $n -gt ${seconds * 5} ] && break; usleep 200000; done; ${condition}`, seconds * 3);
    assert.equal(status, 0, `not reached: ${condition}`);
  }

  async plug(image: string): Promise<void> {
    await this.set('image', image);
    await this.set('plugged', true);
  }

  /** Of the stick. */
  set(property: string, value: Json): Promise<void> {
    return setStick(this.qmp, property, value);
  }

  async unplug(): Promise<void> {
    await this.set('plugged', false);
  }

  /** Until the state of the twin shows a stick, or none. */
  async shown(want: boolean, seconds = 5): Promise<void> {
    await until(`stick bit ${want}`, async () => (((await this.twin.state()).inputs & Ad5mInput.AD5M_IN_USB_STICK) !== 0) === want, seconds, 0.02);
  }

  /** Lines in the trace: state changes of EHCI and OHCI. */
  steps(): number {
    return readFileSync(this.trace).reduce((n, byte) => (byte === 0x0a ? n + 1 : n), 0);
  }
}
