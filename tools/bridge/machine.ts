// Starts the ad5m machine for record-boot.ts and live.ts: temporary overlay on
// the image, controller boards, console and QMP sockets. The machine waits
// until powerOn(), so that nothing it prints is lost.
// SPDX-License-Identifier: GPL-2.0-or-later

import { closeSync, existsSync, fdatasync, fdatasyncSync, openSync, readSync, renameSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { AD5M_TWIN_MAGIC, HEADER_OFF } from './layout.ts';
import { type Forward, nic } from './net.ts';
import { makeStick } from './stick.ts';

const ROOT = resolve(import.meta.dir, '../..');
/** Boot partition of the stock eMMC layout, as in tests/display/boot.py. */
const P1_OFFSET = 73728 * 512;
/** Where the boot ROM looks for boot0, and its magic (docs/bootchain-own.md). */
const BOOT0_OFFSETS = [8 * 1024, 128 * 1024];
const BOOT0_MAGIC = 'eGON.BT0';
const QCOW2_MAGIC = Buffer.from('QFI\xfb', 'latin1');
const SYNC_MS = 5000;
/** For QEMU to end by itself. */
const STOP_MS = 60_000;
const STICK_FILE = 'stick.img';
/** Of the error text that is kept. */
const ERROR_BYTES = 4000;

export interface MachineOptions {
  image: string;
  /** Gets the sockets, the twin region and copies of vendor files. */
  dir: string;
  qemu: string;
  /**
   * `area`: put this boot area into the overlay and start from power on.
   * `flash`: start from what the image holds. `kernel`: start this uImage
   * directly, or the one of the image.
   */
  boot: { area: string } | 'flash' | { kernel?: string | undefined; dtb?: string | undefined };
  mcus?: string | undefined;
  iap: string;
  /** Of QEMU's -icount; `off` follows the wall clock. */
  icount: string;
  /** Timer interrupts of the controllers that are bundled, in us; default none. */
  burstUs?: number;
  /**
   * Raw disk that is used instead of the image and stays after the end. Made
   * from the image if it is missing. Default: the changes are discarded.
   */
  keep?: string | undefined;
  /** What is on the USB stick that is in the port at power on (stick.ts). */
  usb?: readonly string[] | undefined;
  /** Ports of the printer that this computer can reach. Default: no network. */
  net?: readonly Forward[] | undefined;
}

export interface Machine {
  qemu: Bun.Subprocess<'ignore', 'ignore', 'pipe'>;
  twin: string;
  console: string;
  powerOn(): Promise<void>;
  /** What is on the stick in the port. */
  stick: string | null;
  /** Raw image that goes into the port with AD5M_IN_USB_STICK. */
  usbImage: string;
  /** Control socket, free after powerOn(). It has one client at a time. */
  qmp: string;
  /** Where a picture for the chamber camera lies while QEMU reads it. */
  picture: string;
  /** The last lines QEMU wrote to stderr. */
  errors(): string;
  /** Ends QEMU and waits. */
  stop(): Promise<void>;
}

const quote = (path: string) => path.replaceAll(',', ',,');

function tool(cmd: string[]): void {
  const r = Bun.spawnSync(cmd, { timeout: 60_000 });
  if (!r.success) throw new Error(`${cmd[0]}: ${r.stderr.toString().trim() || `exit code ${r.exitCode}`}`);
}

function need(path: string, what: string): string {
  if (!existsSync(path)) throw new Error(`${what} not found: ${path}`);
  return path;
}

function holdsBootChain(image: string): boolean {
  const fd = openSync(image, 'r');
  try {
    return BOOT0_OFFSETS.some((offset) => {
      const magic = Buffer.alloc(BOOT0_MAGIC.length);
      readSync(fd, magic, 0, magic.length, offset + 4);
      return magic.toString('latin1') === BOOT0_MAGIC;
    });
  } finally {
    closeSync(fd);
  }
}

/** QEMU stores the magic last, after the rest of the header (twin.c). */
function hasTwinHeader(path: string): boolean {
  if (!existsSync(path)) return false;
  const fd = openSync(path, 'r');
  try {
    const magic = Buffer.alloc(4);
    return readSync(fd, magic, 0, 4, HEADER_OFF.magic) === 4 && magic.readUInt32LE() === AD5M_TWIN_MAGIC;
  } finally {
    closeSync(fd);
  }
}

/**
 * Makes the kept disk if it is missing. It is raw because the printer never
 * flushes its card: qcow2 holds its tables in memory until QEMU ends, and an
 * abort left a file with mixed up contents. In a raw file every write is in place.
 */
function makeKept(disk: string, qemuImg: string, create: (file: string) => void): void {
  if (existsSync(disk)) {
    const fd = openSync(disk, 'r');
    try {
      const magic = Buffer.alloc(4);
      readSync(fd, magic, 0, 4, 0);
      if (magic.equals(QCOW2_MAGIC)) throw new Error(`${disk} is a qcow2 file. The kept disk is raw: qemu-img convert -O raw OLD NEW`);
    } finally {
      closeSync(fd);
    }
    return;
  }
  // Under other names first: a half made disk must not count as kept.
  const [overlay, part] = [`${disk}.qcow2.part`, `${disk}.part`];
  try {
    for (const f of [overlay, part]) rmSync(f, { force: true });
    create(overlay);
    tool([qemuImg, 'convert', '-O', 'raw', overlay, part]);
    renameSync(part, disk);
  } finally {
    for (const f of [overlay, part]) rmSync(f, { force: true });
  }
}

/** Puts the kept disk on the medium every few seconds, and once more at the end. */
async function syncOften(disk: string, end: Promise<unknown>): Promise<void> {
  const fd = openSync(disk, 'r+');
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    fdatasync(fd, () => (busy = false));
  }, SYNC_MS);
  await end;
  clearInterval(timer);
  while (busy) await Bun.sleep(10);
  fdatasyncSync(fd);
  closeSync(fd);
}

export async function startMachine(o: MachineOptions): Promise<Machine> {
  const at = (name: string) => join(o.dir, name);
  const image = need(resolve(o.image), 'Image');
  need(o.qemu, 'QEMU (scripts/build-native.sh)');
  if (o.boot === 'flash' && !holdsBootChain(image)) throw new Error(`${image} holds no boot chain. Start with a boot area (--area) instead of --flash-boot.`);
  for (const f of ['twin.bin', 'qmp', 'console', 'disk.qcow2', STICK_FILE]) rmSync(at(f), { force: true });
  const [qemuImg, qemuIo] = ['qemu-img', 'qemu-io'].map((n) => join(dirname(o.qemu), n)) as [string, string];
  const args: string[] = [];
  const make = (create: (file: string) => void) => {
    if (o.keep) makeKept(resolve(o.keep), qemuImg, create);
    else create(at('disk.qcow2'));
  };
  if (typeof o.boot === 'object' && 'area' in o.boot) {
    need(join(o.boot.area, 'layout.json'), 'Boot area (tools/bootchain/own/build.sh)');
    const { area } = o.boot;
    make((file) => tool(['python3', join(ROOT, 'tools/bootchain/bootarea.py'), 'overlay', '--area', area, '--qemu-io', qemuIo, '--qemu-img', qemuImg, image, file]));
  } else {
    // The card model wants a power of two; the guest sees unused space.
    make((file) => tool([qemuImg, 'create', '-q', '-f', 'qcow2', '-F', 'raw', '-b', image, file, '8G']));
  }
  if (o.boot !== 'flash' && !('area' in o.boot)) {
    let { kernel, dtb } = o.boot;
    if (kernel) dtb ??= join(dirname(kernel), 'sunxi.dtb');
    else {
      for (const f of ['uImage', 'sunxi.dtb']) {
        rmSync(at(f), { force: true });
        tool(['mcopy', '-n', '-i', `${image}@@${P1_OFFSET}`, `::${f}`, at(f)]);
      }
      [kernel, dtb] = [at('uImage'), at('sunxi.dtb')];
    }
    args.push('-kernel', need(kernel, 'Kernel'), '-dtb', need(dtb!, 'Device tree'));
  }
  let machine = `ad5m,twin=${quote(at('twin.bin'))}`;
  if (o.mcus) {
    const pick = (glob: string) => {
      const name = [...new Bun.Glob(glob).scanSync(need(o.mcus!, 'Controller images'))].sort().at(-1);
      if (!name) throw new Error(`No ${glob} in ${o.mcus}`);
      return quote(join(o.mcus!, name));
    };
    machine += `,mainboard-fw=${pick('Mainboard-*.bin')},eboard-fw=${pick('Eboard-*.{hex,bin}')},eboard-boot=${quote(need(o.iap, 'Eboard bootloader (scripts/build-iap.sh)'))}`;
    if (o.burstUs) args.push('-global', `n32g455-tim.burst-us=${o.burstUs}`);
  }
  let stick: string | null = null;
  if (o.usb?.length) {
    stick = await makeStick(o.usb, at(STICK_FILE));
    args.push('-global', 'ad5m-usb-stick.plugged=on');
  }
  // Also without a stick: the page can put one in.
  args.push('-global', `ad5m-usb-stick.image=${at(STICK_FILE)}`);
  if (o.icount !== 'off') args.push('-icount', o.icount);

  // discard: Forge-X runs fstrim at each start, which would else fill the kept disk.
  // With align=on QEMU writes to stdout each time it is late.
  const qemu = Bun.spawn([o.qemu, '-M', machine, ...args, '-S', '-display', 'none', '-monitor', 'none', '-nic', o.net ? nic(o.net) : 'none',
    '-drive', `file=${quote(o.keep ? resolve(o.keep) : at('disk.qcow2'))},if=sd,format=${o.keep ? 'raw' : 'qcow2'},index=0,discard=unmap`,
    '-chardev', `socket,id=con,path=${quote(at('console'))},server=on,wait=off,logfile=${quote(at('console.log'))}`, '-serial', 'chardev:con',
    '-qmp', `unix:${quote(at('qmp'))},server=on,wait=off`], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
  let text = '';
  const reading = (async () => {
    for await (const part of qemu.stderr) text = (text + new TextDecoder().decode(part)).slice(-ERROR_BYTES);
  })();
  const synced = o.keep ? syncOften(resolve(o.keep), qemu.exited) : null;
  const stop = async () => {
    qemu.kill();
    const late = setTimeout(() => qemu.kill('SIGKILL'), STOP_MS);
    await qemu.exited;
    clearTimeout(late);
    await synced;
  };
  const errors = () => text.trim();
  try {
    for (const end = Date.now() + 10_000; !(['qmp', 'console'].every((f) => existsSync(at(f))) && hasTwinHeader(at('twin.bin'))); await Bun.sleep(50)) {
      if (qemu.exitCode !== null) {
        await Promise.race([reading, Bun.sleep(1000)]);
        throw new Error(`QEMU exited with ${qemu.exitCode}: ${errors()}`);
      }
      if (Date.now() > end) throw new Error('QEMU did not start within 10 s');
    }
  } catch (e) {
    await stop();
    throw e;
  }
  return { qemu, twin: at('twin.bin'), console: at('console'), stick, usbImage: at(STICK_FILE), qmp: at('qmp'), picture: at('camera.jpg'), powerOn: () => powerOn(at('qmp')), errors, stop };
}

/** Resume the paused machine over QMP; 5 s limit. */
function powerOn(path: string): Promise<void> {
  return new Promise((done, fail) => {
    const sock = connect(path);
    let text = '';
    const timer = setTimeout(() => fail(new Error('QMP does not answer')), 5000);
    sock.on('error', fail);
    sock.on('connect', () => sock.write('{"execute":"qmp_capabilities"}\n{"execute":"cont"}\n'));
    sock.on('data', (d: Buffer) => {
      text += d.toString();
      if ((text.match(/"return"/g) ?? []).length < 2) return;
      clearTimeout(timer);
      sock.end();
      done();
    });
  });
}
