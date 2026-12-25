// Runs the stock flasher binaries of an OTA against the emulated boards.
//
// Usage: bun tests/mcu/stock-flash.ts [-v] [--corrupt N] [BOOTLOADER.bin ...]
//   -v            flasher output and all bytes
//   --corrupt N   damage block N once
//
// IAPCommand runs in qemu-arm user mode inside a bubblewrap sandbox. Its
// serial port is a pty; this program copies the bytes to the board and records
// them. The board starts with an empty application flash. Afterwards the flash
// is compared with the image, 'A' starts the application and it must identify.
//
// Default boot loaders: ours, and the factory dump if it exists.
//   AD5M_CONTROL    unpacked control package of an OTA (IAPCommand, images)
//   AD5M_ROOTFS     ARM root filesystem with glibc for the flasher
// SPDX-License-Identifier: GPL-2.0-or-later

import { dlopen, FFIType, ptr } from 'bun:ffi';
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';
import { numberFrom, parse, run } from '../../tools/image/args.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { now } from '../lib/wait.ts';
import {
  bytes, check, checkDictionary, EBOARD, EBOARD_BIN, eboardBoot, emptyEboard, FACTORY_IAP, gdbAt, hex, IDLE_SKIP, type Machine, missing, ownIap, peek, pool,
} from './machine.ts';

const CONTROL = process.env.AD5M_CONTROL;
const ROOTFS = process.env.AD5M_ROOTFS;
const LIMIT = 60;
const APP = 0x08010000;

/** Bytes in one direction; `way` is ">" to the board. */
interface Part { way: '<' | '>'; data: Buffer }
interface Result { log: Part[]; text: string; status: number | string | null; flags: string }

const { symbols: libc } = dlopen('libc.so.6', {
  posix_openpt: { args: [FFIType.i32], returns: FFIType.i32 },
  grantpt: { args: [FFIType.i32], returns: FFIType.i32 },
  unlockpt: { args: [FFIType.i32], returns: FFIType.i32 },
  ptsname_r: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  tcgetattr: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  cfmakeraw: { args: [FFIType.ptr], returns: FFIType.void },
  tcsetattr: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
});

/** A serial line without a board: our end, which does not block, the other end, and its name. */
function openPty(): { host: number; port: number; name: string } {
  const host = libc.posix_openpt(constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK);
  check(host >= 0, 'no pseudo terminal');
  let port = -1;
  try {
    const text = Buffer.alloc(64);
    check(!libc.grantpt(host) && !libc.unlockpt(host) && !libc.ptsname_r(host, ptr(text), text.length), 'no name for the pseudo terminal');
    const name = text.toString('latin1', 0, text.indexOf(0));
    port = openSync(name, constants.O_RDWR | constants.O_NOCTTY);
    const mode = new Uint8Array(256); // more than any struct termios
    check(libc.tcgetattr(port, ptr(mode)) === 0, 'no terminal settings');
    libc.cfmakeraw(ptr(mode));
    check(libc.tcsetattr(port, 0, ptr(mode)) === 0, 'terminal settings refused');
    return { host, port, name };
  } catch (e) {
    if (port >= 0) closeSync(port);
    closeSync(host);
    throw e;
  }
}

/** The result of a call on a descriptor that does not block; null if it would. */
function ready(call: () => number): number | null {
  try {
    return call();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EAGAIN') return null;
    throw e;
  }
}

/** No network, read-only host, private /root and work directory. */
function sandbox(dir: string, control: string, rootfs: string, port: string): string[] {
  const [work, root] = [join(dir, 'work'), join(dir, 'root')];
  mkdirSync(work);
  mkdirSync(root);
  writeFileSync(join(work, 'Update'), '');
  return [
    'bwrap', '--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/home',
    '--bind', root, '/root', '--bind', work, '/mnt', '--tmpfs', '/tmp', '--ro-bind', rootfs, '/tmp/rootfs', '--ro-bind', control, '/tmp/control',
    '--dev-bind', port, '/dev/ttyS1', '--chdir', '/mnt', 'qemu-arm', '-L', '/tmp/rootfs',
  ];
}

async function iapCommand(dir: string, m: Machine, control: string, rootfs: string, corrupt: number | undefined): Promise<Result> {
  const { host, port, name } = openPty();
  const out = join(dir, 'flasher.txt');
  const log: Part[] = [];
  const record = (way: Part['way'], data: Buffer): void => {
    const last = log.at(-1);
    if (last?.way === way) last.data = Buffer.concat([last.data, data]);
    else log.push({ way, data });
  };
  const flasher = (() => {
    try {
      const command = [...sandbox(dir, control, rootfs, name), '/tmp/control/IAPCommand', `/tmp/control/${basename(EBOARD)}`, '/dev/ttyS1'];
      const file = Bun.file(out);
      return Bun.spawn(['sh', '-c', 'exec "$@" 2>&1', 'sh', ...command], { stdin: 'ignore', stdout: file, stderr: 'ignore' });
    } catch (e) {
      closeSync(host);
      closeSync(port);
      throw e;
    }
  })();
  // 'C', then blocks of 1030 bytes: byte 500 of the chosen block.
  const target = corrupt === undefined ? -1 : 1 + 1030 * corrupt + 500;
  let toHost: Buffer = Buffer.alloc(0);
  let sent = 0;
  const part = Buffer.alloc(4096);
  try {
    const end = now() + LIMIT;
    while (flasher.exitCode === null && flasher.signalCode === null) {
      if (now() > end) break;
      const data = await m.listen(0.001);
      if (data) {
        record('<', data);
        toHost = Buffer.concat([toHost, data]);
      }
      // A full terminal must not stop the board: the rest waits.
      if (toHost.length) toHost = toHost.subarray(ready(() => writeSync(host, toHost)) ?? 0);
      for (let size; (size = ready(() => readSync(host, part)));) {
        const read = Buffer.from(part.subarray(0, size));
        if (target >= sent && target < sent + size) read[target - sent]! ^= 1;
        sent += size;
        record('>', read);
        m.write(read);
      }
    }
  } finally {
    flasher.kill('SIGTERM');
    const kill = setTimeout(() => flasher.kill('SIGKILL'), 10_000);
    await flasher.exited;
    clearTimeout(kill);
    closeSync(host);
    closeSync(port);
  }
  const flags = `N32 ${existsSync(join(dir, 'root/N32')) ? 'created' : 'missing'}, Update ${existsSync(join(dir, 'work/Update')) ? 'kept' : 'removed'}`;
  return { log, text: readFileSync(out, 'utf8'), status: flasher.exitCode ?? flasher.signalCode, flags };
}

const text = (data: Buffer): string => data.toString('latin1');

function shown({ way, data }: Part): string {
  const short = text(data).replaceAll('Ready.\r\n', '[R]');
  return `${way} ${String(data.length).padStart(5)} B ${JSON.stringify(short.length > 40 ? `${short.slice(0, 16)}...` : short)}`;
}

/** Both directions without banners; a run of NAK counts as one. */
const exchange = (log: readonly Part[]): string[] =>
  log.map(({ way, data }) => [way, way === '<' ? text(data).replaceAll('Ready.\r\n', '').replace(/\x15+/g, '\x15') : text(data)] as const)
    .filter(([, data]) => data).map(([way, data]) => `${way} ${Buffer.from(data, 'latin1').toString('hex')}`);

interface Report { ok: boolean; lines: string[]; result?: Result }

async function flash(iap: string, control: string, rootfs: string, corrupt: number | undefined, verbose: boolean): Promise<Report> {
  const image = bytes(EBOARD_BIN);
  const began = now();
  const lines: string[] = [];
  let result: Result | undefined;
  let ok = false;
  const dir = temporary('flash');
  try {
    const m = await emptyEboard(dir, [...IDLE_SKIP, ...gdbAt(dir)], iap);
    m.deadline = now() + LIMIT + 30;
    try {
      const r = result = await iapCommand(dir, m, control, rootfs, corrupt);
      if (verbose) lines.push('', r.text);
      const naks = r.log.filter(({ way }) => way === '<').reduce((n, { data }) => n + data.filter((byte) => byte === 0x15).length, 0);
      lines.push(`NAK bytes ${naks}, blocks the flasher sent again ${r.text.split('send error. again').length - 1}`);
      lines.push(`exit status ${r.status}, ${r.flags}`);
      const data = await m.stopped((g) => peek(g, APP, image.length));
      lines.push(`flash equals the image: ${data.equals(image)}`);
      if (!data.equals(image)) lines.push(`first difference at ${hex(APP + data.findIndex((byte, i) => byte !== image[i]))}`);
      await eboardBoot(m);
      checkDictionary(await m.identify());
      lines.push("'A' after the next banner: application identifies");
      ok = r.status === 0 && data.equals(image);
    } catch (e) {
      lines.push(e instanceof Error ? `${e.constructor.name}: ${e.message}` : String(e));
    } finally {
      await m.close();
    }
  } finally {
    discard(dir);
  }
  lines.push(`${ok ? 'ok' : 'FAIL'} in ${(now() - began).toFixed(1)} s`);
  if (verbose && result) lines.unshift(...result.log.map(shown));
  return { ok, lines: [`## ${iap}`, ...lines], result };
}

await run('usage: bun tests/mcu/stock-flash.ts [-v] [--corrupt N] [BOOTLOADER.bin ...]', async (args) => {
  const { values, positionals } = parse({ args, allowPositionals: true, options: { v: { type: 'boolean', short: 'v' }, corrupt: { type: 'string' } } });
  const corrupt = values.corrupt === undefined ? undefined : numberFrom(values.corrupt);
  if (!Bun.which('bwrap') || !Bun.which('qemu-arm')) {
    console.log('skip: needs bwrap and qemu-arm');
    return 0;
  }
  if (!CONTROL || !ROOTFS || missing(join(CONTROL, 'IAPCommand'), join(ROOTFS, 'lib'))) {
    console.log('skip: set AD5M_CONTROL and AD5M_ROOTFS');
    return 0;
  }
  const iaps = positionals.length ? positionals : [await ownIap()];
  if (!positionals.length && existsSync(FACTORY_IAP)) iaps.push(FACTORY_IAP);
  const reports = await pool(2, iaps, (iap) => flash(iap, CONTROL, ROOTFS, corrupt, values.v ?? false));
  for (const { lines } of reports) console.log(lines.join('\n'));
  const [first, second, ...more] = reports.flatMap(({ result }) => (result ? [exchange(result.log)] : []));
  if (first && second && !more.length) console.log(`exchange equal, without banners: ${Bun.deepEquals(first, second)}`);
  return reports.every(({ ok }) => ok) ? 0 : 1;
});
