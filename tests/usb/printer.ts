// The full machine with the stock UI and its own boot area, for hand-run tests
// that install packages. AD5M_AREA: boot area, default build/bootchain-own.
// AD5M_MCU_DIR: directory with Mainboard-20230831.bin and Eboard-20231012.hex.
// SPDX-License-Identifier: GPL-2.0-or-later

import { rmSync, statSync } from 'node:fs';
import { loadavg } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { overlay as putArea } from '../../tools/bootchain/bootarea.ts';
import { Ad5mBootStage } from '../../web/src/twin/layout.gen.ts';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { controllers } from '../lib/controllers.ts';
import { MCU_IMAGES, QEMU, ROOT } from '../lib/paths.ts';
import { Qmp, QmpError } from '../lib/qmp.ts';
import { Twin } from '../lib/twin.ts';
import { now, TimeoutError } from '../lib/wait.ts';
import { makeStick } from './files.ts';
import { setStick } from './machine.ts';

const MCUS = process.env.AD5M_MCU_DIR ?? MCU_IMAGES;
const FRAME = 800 * 480 * 4;
// Seconds of the printer
const STILL_S = 40;
const INSTALL_S = 900;
const START_S = 300;
const OK_BUTTON = [400, 340] as const;

/** An overlay on an eMMC image, with the boot area in it. */
export function overlay(image: string, out: string, qemu = QEMU): void {
  const area = process.env.AD5M_AREA ?? join(ROOT, 'build/bootchain-own');
  const beside = (name: string): string => join(dirname(qemu), name);
  putArea({ area, qemuIo: beside('qemu-io'), qemuImg: beside('qemu-img'), image, file: out });
}

/** A stick with a package, and room to spare. */
export const packageStick = (file: string, out: string): void => makeStick(out, Math.max(64, Math.floor((Math.floor(statSync(file).size / 2 ** 20) * 5) / 4) + 40), { [basename(file)]: file });

export interface Setup {
  program?: string;
  /** The images of the controllers and the boot loader of the eboard. */
  mcus?: string;
  loader?: string;
  icount?: string;
  /** More options of the machine, as emmc=hs200. */
  machine?: string;
  args?: readonly string[];
  /** The console is the socket `serial` in the work directory. Without a reader the guest stops at the first full FIFO. */
  socket?: boolean;
}

export class Printer {
  private readonly began = now();
  private shots = 0;

  private constructor(readonly work: string, readonly disk: string, readonly qemu: Child, readonly qmp: Qmp, readonly twin: Twin) {}

  /** Stands until "cont". `disk` is a file in `work`, raw or .qcow2. */
  static async open(work: string, disk: string, o: Setup = {}): Promise<Printer> {
    const { program = QEMU, mcus = MCUS, loader = join(ROOT, 'build/iap/eboard_iap_64k.bin'), icount = 'shift=1,sleep=off', machine, args = [] } = o;
    const log = `${work}/console.log`;
    for (const name of ['twin', 'qmp', 'serial']) rmSync(join(work, name), { force: true });
    const qemu = start([
      program, '-M', `ad5m,twin=${work}/twin,${controllers(mcus, loader)}${machine ? `,${machine}` : ''}`,
      '-global', 'n32g455-tim.burst-us=200', '-icount', icount, '-display', 'none', '-nic', 'none', '-monitor', 'none',
      '-drive', `file=${disk},if=sd,index=0,format=${disk.endsWith('.qcow2') ? 'qcow2' : 'raw,discard=unmap'}`,
      ...(o.socket ? ['-chardev', `socket,id=con,path=${work}/serial,server=on,wait=off,logfile=${log}`, '-serial', 'chardev:con'] : ['-serial', `file:${log}`]),
      '-qmp', `unix:${work}/qmp,server=on,wait=off`, '-S', ...args,
    ]);
    try {
      return new Printer(work, disk, qemu, await Qmp.open(join(work, 'qmp'), 60, mustRun(qemu)), await Twin.open(join(work, 'twin'), 10, mustRun(qemu)));
    } catch (e) {
      await stop(qemu);
      throw e;
    }
  }

  /** The mapping of a qcow2 file is complete only after a normal end. */
  close(): Promise<void> {
    return stop(this.qemu, 60);
  }

  now(): number {
    mustRun(this.qemu)();
    return this.twin.vtime() / 1e9;
  }

  async sleep(seconds: number): Promise<void> {
    const end = this.now() + seconds;
    while (this.now() < end) await Bun.sleep(20);
  }

  async plug(stick: string): Promise<void> {
    await setStick(this.qmp, 'image', stick);
    await setStick(this.qmp, 'plugged', true);
  }

  async pull(): Promise<void> {
    await setStick(this.qmp, 'plugged', false);
  }

  /** Until the picture of the running system stands still. Returns when it changed last. */
  async rest(): Promise<number> {
    const at = this.twin.head.off_fb;
    const start = this.now();
    let since = start;
    let last = '';
    for (;;) {
      const now = this.now();
      if (now - since >= STILL_S) return since;
      if (now - start > INSTALL_S) throw new TimeoutError(`no rest within ${INSTALL_S} virtual s`);
      // Every 997th byte; 0xf0 ignores a slow fade.
      let picture = '';
      for (let i = 0; i < FRAME; i += 997) picture += String.fromCharCode(this.twin.bytes[at + i]! & 0xf0);
      if (picture !== last || (await this.twin.state()).boot_stage < Ad5mBootStage.AD5M_STAGE_UI) [last, since] = [picture, now];
      await Bun.sleep(200);
    }
  }

  /** Until Klipper has both controllers, and 15 s more. */
  async klipper(): Promise<void> {
    const start = this.now();
    let tapped = start;
    for (;;) {
      const { boot_stage: stage } = await this.twin.state();
      if (stage >= Ad5mBootStage.AD5M_STAGE_KLIPPER) return this.sleep(15);
      const now = this.now();
      if (now - start > START_S) throw new TimeoutError(`no Klipper within ${START_S} virtual s`);
      // 5.1.8 without a printer.cfg asks for levelling before it starts
      // Klipper, and waits for this button.
      if (stage === Ad5mBootStage.AD5M_STAGE_UI && now - tapped > 30) {
        tapped = now;
        await this.twin.command('TOUCH', [...OK_BUTTON, 1]);
        await this.sleep(0.2);
        await this.twin.command('TOUCH', [...OK_BUTTON, 0]);
      }
      await Bun.sleep(200);
    }
  }

  /** A picture, and a line: virtual seconds, host seconds, load, MB of changes. */
  async report(what: string): Promise<void> {
    let shown = join(this.work, `${String(++this.shots).padStart(2, '0')}.png`);
    try {
      await this.qmp.call('screendump', { filename: shown, format: 'png' });
    } catch (e) {
      if (!(e instanceof QmpError) || e.kind !== 'CommandNotFound') throw e;
      // The published QEMU has none.
      shown = 'no picture: this QEMU has no screendump';
    }
    const changed = (statSync(this.disk).blocks * 512) / 1e6;
    console.log(`${what}: v=${this.now().toFixed(0)} s, host ${(now() - this.began).toFixed(0)} s, load ${loadavg()[0]!.toFixed(0)}, ${changed.toFixed(0)} MB changed, ${shown}`);
  }
}
