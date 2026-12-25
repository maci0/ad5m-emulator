// Lets the stock run.sh of an OTA flash both controllers in the full machine.
//
// Usage: bun tests/mcu/mcu-update.ts [-v] [BOOTLOADER]     -v shows the console
//
// The stock kernel starts a shell from the eMMC image, both controllers have
// an erased application. run.sh then calls NationsCommand (mainboard, through
// the ROM loader) and IAPCommand (eboard, through BOOTLOADER, default ours).
// Afterwards the flash of both is compared with the images, byte for byte up
// to the end of the flash, and the mainboard must answer.
//
//   AD5M_KERNEL     stock uImage, with sunxi.dtb next to it
//   AD5M_DISK       raw eMMC image whose partition 6 has the control package
// Without them it is skipped. AD5M_QEMU and MCU_IMAGES: see tests/lib/paths.ts.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse, run } from '../../tools/image/args.ts';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { Console } from '../lib/console.ts';
import { DISK, QEMU } from '../lib/paths.ts';
import { Qmp } from '../lib/qmp.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { now } from '../lib/wait.ts';
import { bytes, check, EBOARD_BIN, filled, FLASH, FLASH_SIZE, hex, MAINBOARD, missing, ownIap, roundUp } from './machine.ts';
import { closed } from './protocol.ts';

const LIMIT = 110;
const KERNEL = process.env.AD5M_KERNEL;
const CMDLINE = 'console=ttyS3,115200 loglevel=4 clk_ignore_unused root=/dev/mmcblk0p6 rw '
  + 'init=/bin/sh cma=16M gpt=1 partitions=boot-resource@mmcblk0p1:'
  + 'env@mmcblk0p2:env-redund@mmcblk0p3:boot@mmcblk0p4:dsp0@mmcblk0p5:'
  + 'rootfs@mmcblk0p6:UDISK@mmcblk0p7';
const MOUNT = 'mount -t proc p /proc; mount -t sysfs s /sys; mount -t devtmpfs d /dev; cd /opt/PROGRAM/control/2*';

class Printer {
  private readonly end = now() + LIMIT;
  private readonly qemu: Child;
  tty?: Console;

  constructor(private readonly dir: string, kernel: string, disk: string, iap: string) {
    const blank = join(dir, 'blank');
    writeFileSync(blank, filled(new Uint8Array(0), 8));
    this.qemu = start([
      QEMU, '-M', `ad5m,mainboard-fw=${blank},eboard-fw=${blank},eboard-boot=${iap}`,
      '-kernel', kernel, '-dtb', join(dirname(kernel), 'sunxi.dtb'), '-append', CMDLINE,
      '-icount', 'shift=3,sleep=off', '-nic', 'none', '-display', 'none', '-monitor', 'none',
      '-serial', `unix:${join(dir, 'tty')},server=on`, '-qmp', `unix:${join(dir, 'qmp')},server=on,wait=off`,
      '-drive', `if=sd,index=0,format=raw,snapshot=on,file=${disk}`,
    ], { stderr: Bun.file(join(dir, 'stderr')), env: { ...process.env, TMPDIR: dir } });
  }

  async open(): Promise<void> {
    this.tty = await Console.open(join(this.dir, 'tty'), now, () => {
      try {
        mustRun(this.qemu)();
      } catch {
        throw new Error(`QEMU exited: ${readFileSync(join(this.dir, 'stderr'), 'utf8')}`);
      }
    });
    await this.tty.expect(/# /, this.left());
  }

  async close(): Promise<void> {
    this.tty?.close();
    await stop(this.qemu);
  }

  /** Seconds that are left to the whole run. */
  private left(): number {
    const left = this.end - now();
    check(left > 0, `not done within ${LIMIT} s`);
    return left;
  }

  /** What a command prints; it must end with status 0 if `mustPass`. */
  async sh(line: string, mustPass = false): Promise<string> {
    const { status, text } = await this.tty!.run(line, this.left());
    check(!mustPass || status === 0, `${line}: status ${status}`);
    return text;
  }

  /** Flash of a controller as its CPU reads it. */
  async flash(board: string): Promise<Buffer> {
    const out = join(this.dir, board);
    const qmp = await Qmp.open(join(this.dir, 'qmp'), 20, mustRun(this.qemu));
    try {
      const cpus = await qmp.call('query-cpus-fast') as { 'cpu-index': number; 'qom-path': string }[];
      const found = cpus.filter((cpu) => cpu['qom-path'].includes(`/${board}/`));
      check(found.length === 1, `${board}: ${JSON.stringify(cpus)}`);
      await qmp.call('memsave', { val: FLASH, size: FLASH_SIZE, filename: out, 'cpu-index': found[0]!['cpu-index'] });
    } finally {
      qmp.close();
    }
    return readFileSync(out);
  }
}

function same(name: string, got: Buffer, image: Buffer): string {
  const want = filled(image, got.length);
  check(want.length === got.length, `${name}: ${got.length} bytes, not ${want.length}`);
  const at = got.findIndex((byte, i) => byte !== want[i]);
  const count = got.reduce((n, byte, i) => n + (byte === want[i] ? 0 : 1), 0);
  check(at < 0, `${name}: ${count} bytes differ, from ${hex(at)}: ${got.toString('hex', at, at + 16)}`);
  return `${name} flash equals the image`;
}

const padded = (image: Buffer, unit: number, fill: number): Buffer => filled(image, roundUp(image.length, unit), fill);

async function update(p: Printer, iap: string): Promise<string[]> {
  // NationsCommand fills the last 16 bytes, IAPCommand the last block.
  const mainboard = padded(bytes(MAINBOARD), 16, 0);
  const boot = filled(bytes(iap), 0x10000);
  const eboard = Buffer.concat([boot, padded(bytes(EBOARD_BIN), 1024, 0xff)]);
  await p.open();
  await p.sh(MOUNT);
  same('blank mainboard', await p.flash('mainboard'), Buffer.alloc(0));
  same('blank eboard', await p.flash('eboard'), boot);
  const out = await p.sh('touch Update; ./run.sh');
  for (const want of ['Chip verification succeeded', 'STM32iap finished']) check(out.includes(want), `no '${want}' from run.sh`);
  await p.sh('[ ! -e Update ]', true);
  const notes = [same('mainboard', await p.flash('mainboard'), mainboard), same('eboard', await p.flash('eboard'), eboard)];
  const identify = [...closed(Buffer.from([8, 0x10, 1, 0, 40]))].map((byte) => `\\x${byte.toString(16).padStart(2, '0')}`).join('');
  await p.sh('stty -F /dev/ttyS5 230400 raw -echo; cat /dev/ttyS5 > /tmp/o &\nsleep 1');
  const answer = await p.sh(`printf '${identify}' > /dev/ttyS5; sleep 1; hexdump -C /tmp/o`);
  // identify_response: message 0, offset 0, 40 bytes of a zlib stream.
  check(/\b00 00 28 78 da/.test(answer), 'mainboard does not answer');
  return [...notes, 'mainboard answers identify'];
}

await run('usage: bun tests/mcu/mcu-update.ts [-v] [BOOTLOADER]', async (args) => {
  const { values, positionals } = parse({ args, allowPositionals: true, options: { v: { type: 'boolean', short: 'v' } } });
  if (!KERNEL || !DISK || missing(KERNEL, DISK)) {
    console.log('skip: set AD5M_KERNEL and AD5M_DISK');
    return 0;
  }
  const iap = positionals[0] ?? await ownIap();
  const began = now();
  const dir = temporary('update');
  let ok = false;
  const p = new Printer(dir, KERNEL, DISK, iap);
  try {
    console.log((await update(p, iap)).join('\n'));
    ok = true;
  } catch (e) {
    console.log(`${e instanceof Error ? `${e.constructor.name}: ${e.message}` : String(e)}\n${p.tty?.text.slice(-2000) ?? ''}`);
  } finally {
    await p.close();
    discard(dir);
  }
  if (values.v) console.log(p.tty?.text ?? '');
  console.log(`${ok ? 'ok' : 'FAIL'} in ${(now() - began).toFixed(1)} s`);
  return ok ? 0 : 1;
});
