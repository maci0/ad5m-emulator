// Starts the ad5m machine for record-boot.ts and live.ts: temporary overlay on
// the image, controller boards, console and QMP sockets. The machine waits
// until powerOn(), so that nothing it prints is lost.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fdatasync, fdatasyncSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { overlay } from '../bootchain/bootarea.ts';
import { AD5M_TWIN_MAGIC, HEADER_OFF } from './layout.ts';
import { type Forward, nic } from './net.ts';
import { makeStick } from './stick.ts';
import { bySignals, ByQmp, type Control, isListed, ownDisk, socketBytes, SYSTEM, TAKEN, tiedQemu } from './system.ts';
import { placeTwin, type TwinPlace } from './twin-place.ts';

/** Boot partition of the stock eMMC layout, as in tests/display/boot.ts. */
const P1_OFFSET = 73728 * 512;
/** Where the boot ROM looks for boot0, and its magic (docs/bootchain-own.md). */
const BOOT0_OFFSETS = [8 * 1024, 128 * 1024];
const BOOT0_MAGIC = 'eGON.BT0';
const QCOW2_MAGIC = Buffer.from('QFI\xfb', 'latin1');
/** Random numbers for the first start, see "Random seed" in docs/base-pack.md. */
const SEED = { offset: 73720 * 512, size: 512, name: 'AD5M-RANDOM-SEED', bytes: 32 };
const SYNC_MS = 5000;
/** Free space below which the machine waits. It writes less than this between two looks. */
export const LEAST_FREE = 300_000_000;
const LOOK_MS = 2000;
/** For QEMU to end by itself. */
const STOP_MS = 60_000;
/** For a QEMU that hangs; one that ends is noticed at once. A busy computer needs more than 10 s. */
const START_MS = 120_000;
/** To copy a disk of 210 MB, on a busy computer too. */
const TOOL_MS = 600_000;
const STICK_FILE = 'stick.img';
/** Of the error text that is kept. */
const ERROR_BYTES = 4000;

export interface MachineOptions {
  image: string;
  /** Gets copies of vendor files, the sockets if its path is not too long for them, and the twin region if there is no shared memory. */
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
  /** Give `keep` random numbers of its own when it is made. Not for an image of the user. */
  seed?: boolean;
  /** The eMMC of a machine that is made now offers HS200. A `keep` that is there goes on with the chip that it was made with. */
  emmc?: Emmc | undefined;
  /** The same of the transfer times of the eMMC and the heat of the processor. */
  timed?: boolean | undefined;
  /** The same of the single-core processor speed (patch 0233). */
  cpuSpeed?: boolean | undefined;
  /** What is on the USB stick that is in the port at power on (stick.ts). */
  usb?: readonly string[] | undefined;
  /** Write the console to console.log in `dir` too. QEMU writes it from the thread of the processors, which then waits for a busy disk. */
  consoleLog?: boolean;
  /** Called when the machine stops for want of disk space, with a sentence about it, and with null when it goes on. */
  onWait?: ((why: string | null) => void) | undefined;
  /** Ports of the printer that this computer can reach. Default: no network. */
  net?: readonly Forward[] | undefined;
  /** Pause and end the machine over a control socket. Default: only in Windows. */
  controlSocket?: boolean;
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

/**
 * Started with nohup: the printer goes on when the terminal is closed. Read before
 * anything handles the signal. A child does not inherit it, so it needs a group of its own.
 */
export const staysWithoutTerminal = existsSync('/proc/self/status') && (parseInt(/^SigIgn:\s*([0-9a-f]+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]?.slice(-1) ?? '0', 16) & 1) === 1;
/** What ends the machine: Ctrl-C, kill, and a closed terminal. In Windows Ctrl-Break too; SIGHUP is its closed window. */
export const END_SIGNALS: readonly NodeJS.Signals[] = SYSTEM === 'windows' ? ['SIGINT', 'SIGBREAK', 'SIGHUP'] : staysWithoutTerminal ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];

const quote = (path: string) => path.replaceAll(',', ',,');

function tool(cmd: string[]): void {
  const r = Bun.spawnSync(cmd, { timeout: TOOL_MS });
  if (!r.success) throw new Error(`${cmd[0]}: ${r.stderr.toString().trim() || (r.exitedDueToTimeout ? `it took more than ${TOOL_MS / 1000} s` : r.signalCode ?? `exit code ${r.exitCode}`)}`);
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
export function hasTwinHeader(path: string): boolean {
  if (!existsSync(path)) return false;
  const fd = openSync(path, 'r');
  try {
    const magic = Buffer.alloc(4);
    return readSync(fd, magic, 0, 4, HEADER_OFF.magic) === 4 && magic.readUInt32LE() === AD5M_TWIN_MAGIC;
  } finally {
    closeSync(fd);
  }
}

/** Writes the seed, which no two disks may share. A disk that has something in that place stays as it is. */
export function seedDisk(disk: string): void {
  const fd = openSync(disk, 'r+');
  try {
    const sector = Buffer.alloc(SEED.size);
    if (readSync(fd, sector, 0, SEED.size, SEED.offset) !== SEED.size || sector.some((b) => b !== 0)) return;
    sector.write(SEED.name, 'latin1');
    randomBytes(SEED.bytes).copy(sector, SEED.name.length);
    writeSync(fd, sector, 0, SEED.size, SEED.offset);
  } finally {
    closeSync(fd);
  }
}

/** The one that -M emmc= knows. The page has the same field in its note of a printer. */
export const HS200 = 'hs200';
export type Emmc = typeof HS200;
type Made = Pick<MachineOptions, 'emmc' | 'timed' | 'cpuSpeed'>;
/** What a kept disk was made with, in a file beside it: {"emmc":"hs200","timed":true,"cpuSpeed":true}. Those of v1.0.0 have none, v1.1.0 no `timed`, v1.2.0 no `cpuSpeed`. */
export const madeWith = (disk: string): string => `${disk}.machine`;

function madeOf(disk: string): Made {
  const file = madeWith(realpathSync(disk));
  if (!existsSync(file)) return {};
  let made: unknown;
  try {
    made = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // The same words as for a value that nobody knows.
  }
  const facts = made && typeof made === 'object' ? Object.entries(made) : [];
  if (!facts.length || !facts.every(([k, v]) => k === 'emmc' && v === HS200 || (k === 'timed' || k === 'cpuSpeed') && v === true)) throw new Error(`${file} names a machine that this version does not know, or is damaged. If a newer version of the program made this printer, use that one.`);
  return Object.fromEntries(facts) as Made;
}

/**
 * Makes the kept disk if it is missing. It is raw because the printer never
 * flushes its card: qcow2 holds its tables in memory until QEMU ends, and an
 * abort left a file with mixed up contents. In a raw file every write is in place.
 */
function makeKept(disk: string, image: string, qemuImg: string, { seed, emmc, timed, cpuSpeed }: MachineOptions, create: (file: string) => void): void {
  if (existsSync(disk)) {
    // The printer would stay dark, without a word.
    if (statSync(disk).size < statSync(image).size) throw new Error(`${disk} is cut off: it is smaller than the factory disk. Put a whole copy there, or start from the factory state with --reset.`);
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
    // It can hold the name and the key of a wireless network.
    chmodSync(part, 0o600);
    if (seed) seedDisk(part);
    if (emmc || timed || cpuSpeed) writeFileSync(madeWith(disk), `${JSON.stringify({ emmc, ...(timed && { timed }), ...(cpuSpeed && { cpuSpeed }) } satisfies Made)}\n`);
    else rmSync(madeWith(disk), { force: true });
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

/**
 * Pauses the machine while its disk file has no room: a write that fails is
 * dropped by QEMU's card model, and the printer would not notice. `free` in bytes.
 * `tell` gets a sentence for the user, and whether the machine waits from here on.
 */
export function waitForSpace(free: () => number, pause: (on: boolean) => void, tell: (text: string, waits: boolean) => void, every = LOOK_MS): () => void {
  let paused = false;
  const timer = setInterval(() => {
    if ((free() < LEAST_FREE) === paused) return;
    paused = !paused;
    pause(paused);
    tell(paused ? `The printer waits: less than ${LEAST_FREE / 1e6} MB are free on the disk of this computer; make space, and it goes on by itself.` : 'There is space again. The printer goes on.', paused);
  }, every);
  return () => clearInterval(timer);
}

export async function startMachine(o: MachineOptions): Promise<Machine> {
  const place = placeTwin(o.dir);
  // However this process ends, short of SIGKILL.
  process.once('exit', place.remove);
  try {
    return await start(o, place);
  } catch (e) {
    place.remove();
    throw e;
  }
}

async function start(o: MachineOptions, { twin, usedBy, remove }: TwinPlace): Promise<Machine> {
  const at = (name: string) => join(o.dir, name);
  const image = need(resolve(o.image), 'Image');
  need(o.qemu, 'QEMU (scripts/build-native.sh)');
  if (o.boot === 'flash' && !holdsBootChain(image)) throw new Error(`${image} holds no boot chain. Start with a boot area (--area) instead of --flash-boot.`);
  for (const f of ['qmp', 'control', 'console', 'disk.qcow2', STICK_FILE]) rmSync(at(f), { force: true });
  const [qemuImg, qemuIo] = ['qemu-img', 'qemu-io'].map((n) => join(dirname(o.qemu), n + extname(o.qemu))) as [string, string];
  const args: string[] = [];
  const make = (create: (file: string) => void) => {
    if (o.keep) makeKept(resolve(o.keep), image, qemuImg, o, create);
    else create(at('disk.qcow2'));
  };
  if (typeof o.boot === 'object' && 'area' in o.boot) {
    need(join(o.boot.area, 'layout.json'), 'Boot area (tools/bootchain/own/build.sh)');
    const { area } = o.boot;
    make((file) => overlay({ area, qemuIo, qemuImg, image, file }));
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
  const { emmc, timed, cpuSpeed } = o.keep ? madeOf(resolve(o.keep)) : o;
  if (timed) args.push('-global', 't113-smhc.timing=on', '-global', 't113-ths.heat=on');
  let machine = `ad5m,twin=${quote(twin)}${emmc ? `,emmc=${emmc}` : ''}${cpuSpeed ? ',cpu-speed=on' : ''}`;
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
  const short = Buffer.byteLength(at('console')) > socketBytes(SYSTEM) ? mkdtempSync(join(tmpdir(), 'ad5m-')) : null;
  const [con, qmp, own] = ['console', 'qmp', 'control'].map((n) => join(short ?? o.dir, n)) as [string, string, string];
  const byQmp = o.controlSocket ?? SYSTEM === 'windows';
  // KILL: a machine that waits for disk space is stopped and would not act on TERM. The kept disk is raw, written in place.
  const command = tiedQemu([o.qemu, '-M', machine, ...args, '-S', '-display', 'none', '-monitor', 'none', '-nic', o.net ? nic(o.net) : 'none',
    '-drive', `file=${quote(o.keep ? resolve(o.keep) : at('disk.qcow2'))},if=sd,format=${o.keep ? 'raw' : 'qcow2'},index=0,discard=unmap`,
    '-chardev', `socket,id=con,path=${quote(con)},server=on,wait=off${o.consoleLog ? `,logfile=${quote(at('console.log'))}` : ''}`, '-serial', 'chardev:con',
    '-qmp', `unix:${quote(qmp)},server=on,wait=off`, ...(byQmp ? ['-qmp', `unix:${quote(own)},server=on,wait=off`] : [])]);
  const qemu = Bun.spawn(o.keep ? ownDisk(resolve(o.keep), command) : command, { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', detached: staysWithoutTerminal });
  usedBy(qemu.pid);
  let text = '';
  const reading = (async () => {
    for await (const part of qemu.stderr) text = (text + new TextDecoder().decode(part)).slice(-ERROR_BYTES);
  })();
  let control: Control | null = byQmp ? null : bySignals(qemu);
  const synced = o.keep ? syncOften(resolve(o.keep), qemu.exited) : null;
  const disk = dirname(o.keep ? resolve(o.keep) : o.dir);
  const freed = waitForSpace(() => {
    const { bavail, bsize } = statfsSync(disk);
    return bavail * bsize;
  }, (on) => control?.pause(on), (text, waits) => {
    console.error(text);
    o.onWait?.(waits ? text : null);
  });
  void qemu.exited.then(() => {
    freed();
    remove();
    if (short) rmSync(short, { recursive: true, force: true });
  });
  const stop = async () => {
    freed();
    // It has no control socket yet, or no longer.
    if (control) control.end();
    else qemu.kill();
    const late = setTimeout(() => qemu.kill('SIGKILL'), STOP_MS);
    await qemu.exited;
    clearTimeout(late);
    await synced;
  };
  const errors = () => text.trim();
  try {
    for (const end = Date.now() + START_MS; !([qmp, con, ...(byQmp ? [own] : [])].every(isListed) && hasTwinHeader(twin)); await Bun.sleep(50)) {
      if (qemu.exitCode !== null || qemu.signalCode !== null) {
        await Promise.race([reading, Bun.sleep(10_000)]);
        if (o.keep && qemu.exitCode === TAKEN) throw new Error(`Another QEMU still uses ${resolve(o.keep)}. End it first: fuser "${resolve(o.keep)}" names its process.`);
        const older = emmc && errors().includes("Property 'ad5m-machine.emmc' not found") ? 'v1.1.0' : timed && /Property 't113-(smhc.timing|ths.heat)' not found/.test(errors()) ? 'v1.2.0' : cpuSpeed && errors().includes("Property 'ad5m-machine.cpu-speed' not found") ? 'v1.3.0' : null;
        if (older) throw new Error(`${o.qemu} is older than ${older} and cannot run this printer. Leave --qemu out, or build the present one with scripts/build-native.sh.`);
        throw new Error(`QEMU exited with ${qemu.exitCode ?? qemu.signalCode}: ${errors()}`);
      }
      if (Date.now() > end) throw new Error(`QEMU did not start within ${START_MS / 1000} s`);
    }
  } catch (e) {
    await stop();
    throw e;
  }
  control ??= new ByQmp(own);
  return { qemu, twin, console: con, stick, usbImage: at(STICK_FILE), qmp, picture: at('camera.jpg'), powerOn: () => powerOn(qmp), errors, stop };
}

/** Resume the paused machine over QMP. */
function powerOn(path: string): Promise<void> {
  return new Promise((done, fail) => {
    const sock = connect(path);
    let text = '';
    const timer = setTimeout(() => fail(new Error(`QEMU did not answer within ${START_MS / 1000} s`)), START_MS);
    sock.on('error', fail);
    sock.on('close', () => {
      clearTimeout(timer);
      fail(new Error('QEMU ended before the machine had power'));
    });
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
