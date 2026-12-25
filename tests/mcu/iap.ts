// Cases of the eboard's boot loader: ours, and the factory's if its dump is there.
// SPDX-License-Identifier: GPL-2.0-or-later

import { dlopen, FFIType, ptr } from 'bun:ffi';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { type Case, identifyEboard } from './firmware.ts';
import {
  buildIap, bytes, check, checkDictionary, eboard, EBOARD_BIN, eboardBoot, emptyEboard, FACTORY_IAP, filled, gdbAt, hex, IAP, Machine, poke, words,
} from './machine.ts';

/** Size of the data in a block. */
export const BLOCK = 1024;
const [ACK, NAK, END] = ['\x06', '\x15', '\x04'];
// 128 ns per insn: about the 8 MHz HSI the boot loader runs from.
const HSI_SPEED = ['-icount', 'shift=7'];

export function crcXmodem(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}

/** A block of the download, filled up to its size. */
export function blockFrame(seq: number, data: Uint8Array, { fill = 0xff, bad = false } = {}): Buffer {
  const body = filled(data, BLOCK, fill);
  const crc = crcXmodem(body) ^ (bad ? 1 : 0);
  return Buffer.concat([Buffer.from([1, seq & 0xff, data.length & 0xff, data.length >> 8]), body, Buffer.from([crc & 0xff, crc >> 8])]);
}

const guestLog = (dir: string): string[] => ['-d', 'guest_errors', '-D', join(dir, 'guest-errors')];
const lateBytes = (dir: string): number => readFileSync(join(dir, 'guest-errors'), 'latin1').split('byte not read in time').length - 1;

function allInTime(dir: string): void {
  const late = lateBytes(dir);
  check(late === 0, `${late} bytes read too late`);
}

const shown = (data: Uint8Array): string => Buffer.from(data).toString('hex');
/** Without the NAK at its start. */
function afterNak(data: Buffer): Buffer {
  const at = data.findIndex((byte) => byte !== 0x15);
  return data.subarray(at < 0 ? data.length : at);
}

/** Sends the first `limit` blocks of the stock application. Block `bad` goes first with a wrong CRC. */
async function download(m: Machine, { bad = -1, limit = Infinity } = {}): Promise<number> {
  const image = bytes(EBOARD_BIN);
  await m.recvUntil('Ready.\r\n');
  m.write('C');
  await m.recvUntil(ACK);
  const count = Math.min(limit, Math.ceil(image.length / BLOCK));
  for (let seq = 0; seq < count; seq++) {
    const data = image.subarray(seq * BLOCK, (seq + 1) * BLOCK);
    if (seq === bad) {
      m.write(blockFrame(seq, data, { bad: true }));
      const r = await m.recv();
      check(!afterNak(r).length, `block ${seq} with a wrong CRC: ${shown(r)}`);
    }
    m.write(blockFrame(seq, data));
    let r = await m.recv();
    // NAK repeats until the next good block.
    while (seq === bad && !afterNak(r).length) r = await m.recv();
    if (seq === bad) r = afterNak(r);
    check(r.toString('latin1') === ACK, `block ${seq}: ${shown(r)}`);
  }
  m.write(END);
  await m.recvUntil(ACK);
  return count;
}

/** After the end the boot loader resets the chip, so 'A' comes later. */
async function flash(m: Machine, dir: string): Promise<string> {
  const count = await download(m, { bad: 5 });
  allInTime(dir);
  await eboardBoot(m);
  checkDictionary(await m.identify());
  return `${count} blocks programmed, one after a CRC error; application answers`;
}

/** The build option for a line that damages bytes: one NAK per bad block. */
async function nakOnce(m: Machine): Promise<string> {
  await download(m, { limit: 1 });
  await m.recvUntil('Ready.\r\n');
  m.write('C');
  await m.recvUntil(ACK);
  m.write(blockFrame(0, new Uint8Array(BLOCK), { bad: true }));
  check((await m.recv()).toString('latin1') === NAK, 'reply to a wrong CRC');
  check(!(await m.listen(0.5)), 'more bytes after NAK');
  return 'one NAK for a wrong CRC';
}

/** A short download at the instruction rate of the board. */
async function hsi(m: Machine, dir: string): Promise<string> {
  const count = await download(m, { bad: 2, limit: 4 });
  allInTime(dir);
  return `${count} blocks back to back at 128 ns per insn, every byte read in time`;
}

/** 'A' is acknowledged before the boot loader looks at the image. */
async function invalid(m: Machine): Promise<string> {
  await m.recvUntil('Ready.\r\n');
  m.write('A');
  let data: Buffer = Buffer.alloc(0);
  while (data.toString('latin1').split(ACK).length <= 3) data = Buffer.concat([data, await m.recv()]);
  check(data.toString('latin1').endsWith(ACK.repeat(3)), shown(data));
  return "'A' acknowledged over and over, nothing started";
}

/** At the jump no interrupt is enabled, pending or masked, as after reset. */
async function jump(m: Machine): Promise<string> {
  const entry = (bytes(EBOARD_BIN).readUInt32LE(4) & ~1) >>> 0;
  await m.recvUntil('Ready.\r\n');
  const [state, vtor, sp] = await m.stopped(async (g) => {
    m.write('A');
    await g.runTo(entry);
    const got: Record<string, number> = {};
    for (const name of ['primask', 'faultmask', 'basepri', 'control']) got[name] = await g.reg(name);
    for (let i = 0; i < 3; i++) {
      got[`ISER${i}`] = await g.word(0xe000e100 + 4 * i);
      got[`ISPR${i}`] = await g.word(0xe000e200 + 4 * i);
    }
    got['ICSR pending'] = (await g.word(0xe000ed04)) & 0x17fff1ff;
    got['SysTick CSR'] = (await g.word(0xe000e010)) & 0x10003;
    got['USART1 CTRL1'] = await g.word(0x4001380c);
    return [got, await g.word(0xe000ed08), await g.reg('sp')] as const;
  });
  const left = Object.entries(state).filter(([, v]) => v);
  check(!left.length, left.map(([name, v]) => `${name} ${hex(v)}`).join(', '));
  check(vtor === 0x08010000 && sp === 0x20020000, `VTOR ${hex(vtor)} SP ${hex(sp)}`);
  return `${Object.keys(state).join(', ')}: 0`;
}

const TIOCOUTQ = 0x5411;
const { symbols: libc } = dlopen('libc.so.6', { ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.ptr], returns: FFIType.i32 } });

/** Bytes that the other side of a UNIX socket has not read. */
function unread(socket: Socket): number {
  const { fd } = (socket as unknown as { _handle: { fd: number } })._handle;
  const count = new Int32Array(1);
  check(libc.ioctl(fd, TIOCOUTQ, ptr(count)) === 0, `no TIOCOUTQ for descriptor ${fd}`);
  return socket.writableLength + count[0]!;
}

/**
 * A block that comes while the boot loader still erases the application.
 *
 * The model never shows a busy flash. The stop makes the host as fast as can
 * be, whatever the load.
 */
async function fastHost(m: Machine, dir: string): Promise<string> {
  await m.recvUntil('Ready.\r\n');
  await m.stopped(async (g) => {
    check((await g.call('Z2,40022004,4')) === 'OK', 'no watchpoint on FLASH_KEY');
    m.write('C');
    await g.call('c');
    m.write(blockFrame(0, bytes(EBOARD_BIN).subarray(0, BLOCK)));
    // Until QEMU has all of it.
    await m.until(() => unread(m.ports[0]!.socket) === 0);
    await g.call('z2,40022004,4');
  });
  await m.recvUntil(ACK + ACK);
  allInTime(dir);
  return 'a block during the erase, every byte read in time';
}

/** A byte that arrives between the flag test and WFI ends the WFI. */
async function wakeup(m: Machine, dir: string): Promise<string> {
  const count = await download(m, { limit: 3 });
  allInTime(dir);
  return `${count} blocks with a wide gap before WFI, every byte read in time`;
}

/** The check above finds a fault: here only SysTick ends the WFI. */
async function wakeupControl(m: Machine, dir: string): Promise<string> {
  await download(m, { limit: 3 });
  const late = lateBytes(dir);
  check(late > 100, 'no late byte found');
  return `faulty bootloader detected, ${late} bytes read too late`;
}

/**
 * DMA takes a byte that came while its channel was off.
 *
 * The factory boot loader enables the RXDNE interrupt but leaves the byte to
 * DMA1 channel 5, which its handler turns off for a while. A byte left in
 * RXDNE would interrupt for ever.
 */
async function dmaOff(m: Machine): Promise<string> {
  const [config, status, rxdne] = [0x40020058, 0x40013800, 0x20];
  await m.recvUntil('Ready.\r\n');
  const on = await m.stopped(async (g) => {
    const value = await g.word(config);
    check(value & 1, `channel 5 is off: ${hex(value)}`);
    await poke(g, config, words(value & ~1));
    return value;
  });
  // Two bytes: the second one waits, so the line does not get idle.
  m.write('BB');
  await m.until(() => m.stopped(async (g) => {
    if (!((await g.word(status)) & rxdne)) return false;
    await poke(g, config, words(on));
    check(!((await g.word(status)) & rxdne), 'RXDNE stays set');
    return true;
  }), 0.02);
  while (await m.listen(0));
  await m.recvUntil('Ready.\r\n');
  await m.recvUntil('Ready.\r\n');
  return 'two late bytes taken, banners go on';
}

/** A boot loader with 240 insns (31 us) between test and WFI. */
const slowWait = (dir: string, beforeWfi = ''): Promise<string> =>
  buildIap(join(dir, 'iap'), `-DIAP_BEFORE_WFI()=do { for (volatile int i = 0; i < 40; i++) {} ${beforeWfi} } while (0)`);
const atHsi = (dir: string, iap?: string): Promise<Machine> => emptyEboard(dir, [...HSI_SPEED, ...guestLog(dir)], iap);
const withGdb = (dir: string, iap?: string): Promise<Machine> => eboard(dir, gdbAt(dir), iap);

export const IAP_CASES: Record<string, Case> = {
  iap_flash: { start: (dir) => emptyEboard(dir, guestLog(dir)), body: flash },
  iap_nak_once: { start: async (dir) => emptyEboard(dir, [], await buildIap(join(dir, 'iap'), '-DIAP_NAK_ONCE=1')), body: nakOnce },
  iap_hsi: { start: (dir) => atHsi(dir), body: hsi },
  iap_invalid: { start: (dir) => emptyEboard(dir), body: invalid },
  iap_jump: { start: (dir) => withGdb(dir), body: jump },
  iap_fast_host: { start: (dir) => emptyEboard(dir, [...gdbAt(dir), ...HSI_SPEED, ...guestLog(dir)]), body: fastHost },
  iap_wakeup: { start: async (dir) => atHsi(dir, await slowWait(dir)), body: wakeup },
  iap_wakeup_control: { start: async (dir) => atHsi(dir, await slowWait(dir, 'NVIC_ICER1 = NVIC1_USART1;')), body: wakeupControl },
  factory_flash: { start: (dir) => emptyEboard(dir, guestLog(dir), FACTORY_IAP), body: flash },
  factory_invalid: { start: (dir) => emptyEboard(dir, [], FACTORY_IAP), body: invalid },
  factory_dma_off: { start: (dir) => withGdb(dir, FACTORY_IAP), body: dmaOff },
  factory_identify: { start: (dir) => eboard(dir, [], FACTORY_IAP), body: identifyEboard },
};
