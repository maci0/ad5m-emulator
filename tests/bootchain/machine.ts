// One QEMU process that starts from its eMMC, for the boot chain tests, and the
// disks for it. AD5M_ICOUNT replaces the clock of docs/running.md; empty is
// wall-clock time.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { placeOf } from '../../tools/image/geometry.ts';
import { overlay } from '../../tools/bootchain/bootarea.ts';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { Connection } from '../lib/connection.ts';
import { registers } from '../lib/gdb.ts';
import { QEMU } from '../lib/paths.ts';
import { type Json, Qmp } from '../lib/qmp.ts';
import { now, TimeoutError, until } from '../lib/wait.ts';
import { tool } from '../usb/files.ts';

const ICOUNT = process.env.AD5M_ICOUNT ?? 'shift=1,sleep=off';

const beside = (name: string): string => join(dirname(QEMU), name);
export const QEMU_IO = beside('qemu-io');

export interface Options {
  drive?: string;
  /** Default qcow2. */
  format?: 'qcow2' | 'raw';
  /** The drive is not written. */
  snapshot?: boolean;
  /** Properties of the machine, as KEY=VALUE,... */
  machine?: string;
  /** No instruction runs before the first type(). */
  keys?: boolean;
  extra?: readonly string[];
}

/** Its files are in the directory `out`: console.log, qemu.log, stderr.log, qmp, gdb, con. */
export class Machine {
  readonly began = now();
  private monitor: Promise<Qmp> | undefined;
  private keyboard: Promise<Connection> | undefined;

  private constructor(readonly out: string, readonly qemu: Child) {}

  static start(directory: string, { drive, format = 'qcow2', snapshot = false, machine = '', keys = false, extra = [] }: Options = {}): Machine {
    const out = resolve(directory);
    mkdirSync(out, { recursive: true });
    const at = (name: string): string => join(out, name);
    for (const name of ['qmp', 'gdb', 'con']) rmSync(at(name), { force: true });
    for (const name of ['console.log', 'stderr.log']) writeFileSync(at(name), '');
    const serial = keys ? ['-chardev', `socket,id=con,path=${at('con')},server=on,wait=on,logfile=${at('console.log')}`, '-serial', 'chardev:con'] : ['-serial', `file:${at('console.log')}`];
    return new Machine(out, start([
      QEMU, '-M', `ad5m${machine && `,${machine}`}`, '-display', 'none', '-nic', 'none', ...serial,
      '-qmp', `unix:${at('qmp')},server=on,wait=off`, '-gdb', `unix:${at('gdb')},server=on,wait=off`, '-d', 'guest_errors', '-D', at('qemu.log'),
      ...(ICOUNT ? ['-icount', ICOUNT] : []), ...(drive ? ['-drive', `file=${drive},if=sd,format=${format},index=0${snapshot ? ',snapshot=on' : ''}`] : []), ...extra,
    ], { stderr: Bun.file(at('stderr.log')) }));
  }

  async close(): Promise<void> {
    for (const link of [this.monitor, this.keyboard]) void link?.then((l) => l.close(), () => {});
    await stop(this.qemu);
  }

  get running(): boolean {
    return this.qemu.exitCode === null && this.qemu.signalCode === null;
  }

  private read(name: string): string {
    return readFileSync(join(this.out, name), 'utf8').replace(/\r\n?/g, '\n');
  }

  /** The console so far. A line ends with \n only. */
  text(): string {
    return this.read('console.log');
  }

  /** What QEMU has said. */
  errors(): string {
    return this.read('stderr.log');
  }

  /** Until the console has `pattern`. */
  async wait(pattern: RegExp, seconds: number): Promise<void> {
    try {
      await until(String(pattern), () => {
        // First: what it wrote before its end counts.
        const { running } = this;
        if (pattern.test(this.text())) return true;
        if (!running) throw new Error(`QEMU ended with ${this.qemu.exitCode ?? this.qemu.signalCode}: ${this.errors().slice(-500)}`);
        return false;
      }, seconds, 0.1);
    } catch (e) {
      if (!(e instanceof TimeoutError)) throw e;
      throw new TimeoutError(`no ${pattern} within ${seconds.toFixed(0)} s; the console ends with:\n${this.text().slice(-1500)}`);
    }
  }

  /** Sends keys to the console of a machine with `keys`. */
  async type(text: string): Promise<void> {
    // The connection takes the output all the time: a full socket holds the port.
    this.keyboard ??= Connection.open(join(this.out, 'con'), 1, 20, mustRun(this.qemu));
    (await this.keyboard).write(text);
  }

  async qmp(command: string, args: Record<string, Json> = {}): Promise<Json> {
    this.monitor ??= Qmp.open(join(this.out, 'qmp'), 30, mustRun(this.qemu));
    return (await this.monitor).call(command, args);
  }

  /** r0 to r15; the guest runs on. */
  regs(cpu = 0): Promise<number[]> {
    return registers(join(this.out, 'gdb'), cpu);
  }

  /** Returns the path of the picture. */
  async shot(name: string): Promise<string> {
    const filename = join(this.out, name);
    await this.qmp('screendump', { filename, format: 'png' });
    return filename;
  }
}

/** Makes `file` anew: a qcow2 over `image` with the boot area in it. */
export function makeOverlay(image: string, area: string, file: string): void {
  rmSync(file, { force: true });
  overlay({ area, qemuIo: QEMU_IO, qemuImg: beside('qemu-img'), image, file });
}

/** Clones a disk to `copy` and adds executable files to its root file system. */
export function copyWithFiles(image: string, copy: string, files: Record<string, string>): void {
  tool(['cp', '--reflink=auto', '--sparse=always', image, copy], undefined, 60);
  const source = `${copy}.file`;
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(source, text);
    // Its status is 0 even if a command fails.
    for (const command of [`write ${source} ${name}`, `sif ${name} mode 0100755`]) tool(['debugfs', '-w', '-R', command, `${copy}?offset=${placeOf('rootfs').offset}`], undefined, 30);
  }
  rmSync(source, { force: true });
}

const IMAGES = [['mainboard-fw', 'Mainboard-20230831.bin'], ['eboard-fw', 'Eboard-20231012.bin'], ['eboard-boot', 'ad5mpro_eboard_bootloader.bin']] as const;

/** Both controllers with the stock firmware in `dir`. */
export const controllers = (dir: string): string => IMAGES.map(([property, name]) => `${property}=${join(dir, name)}`).join(',');
