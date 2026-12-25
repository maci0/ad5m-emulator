// Cases of the mainboard's ROM loader, and of code that changes under the
// idle loop. The loader is entered through BOOT0 and NRST.
// SPDX-License-Identifier: GPL-2.0-or-later

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Case, plainMainboard } from './firmware.ts';
import {
  both, branch, bytes, check, checkDictionary, filled, FLASH, FLASH_SIZE, gdbAt, hex, IDLE_SKIP, Machine, MAINBOARD, poke, qmpAt, roundUp, SRAM, words,
} from './machine.ts';
import { now, TimeoutError } from '../lib/wait.ts';

export const PAGE = 2048;
/** Status words of the loader. */
const [DONE, REFUSED] = [0xa000, 0xb038];

/** CRC-32/MPEG-2 over little-endian words, as the CRC unit computes it. */
export function crcWords(data: Buffer): number {
  let crc = 0xffffffff;
  for (let at = 0; at < data.length; at += 4) {
    crc ^= data.readUInt32LE(at);
    for (let i = 0; i < 32; i++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
  }
  return crc >>> 0;
}

const xor = (data: Uint8Array): number => data.reduce((a, b) => a ^ b, 0);

/** One request to the ROM loader. Returns its status word. */
async function romCall(m: Machine, command: number, param = 0, data: Uint8Array = new Uint8Array(0)): Promise<number> {
  const head = Buffer.from([0xaa, 0x55, command, 0, data.length & 0xff, data.length >> 8]);
  const frame = Buffer.concat([head, words(param), data]);
  m.write(Buffer.from([...frame, xor(frame)]));
  let r: Buffer = Buffer.alloc(0);
  while (r.length < 6 || r.length < 9 + r.readUInt16LE(4)) r = Buffer.concat([r, await m.recv()]);
  // After a reset the application may have spoken already.
  const size = 9 + r.readUInt16LE(4);
  m.link.unread = r.subarray(size);
  r = r.subarray(0, size);
  check(r.subarray(0, 4).equals(frame.subarray(0, 4)), `reply head ${r.toString('hex', 0, 4)}`);
  check(xor(r) === 0, `checksum of ${r.toString('hex')}`);
  return r.readUInt16BE(size - 3);
}

async function expect(m: Machine, what: string, want: number, ...call: [command: number, param?: number, data?: Uint8Array]): Promise<void> {
  const got = await romCall(m, ...call);
  check(got === want, `${what}: ${hex(got)}`);
}

async function enterRom(m: Machine): Promise<void> {
  await m.setInput('boot0', 0, 1);
  await m.setInput('nrst', 0, 0);
  await m.setInput('nrst', 0, 1);
  await m.setInput('boot0', 0, 0);
}

/** The first reply of the ROM loader after enterRom(). */
async function romInfo(m: Machine): Promise<Buffer> {
  // The reset runs after the pin change; until then the request is lost. The
  // application may send its stats message before it, every 5 s.
  const info = Buffer.from('aa551000000000000000ef', 'hex');
  const head = info.subarray(0, 4);
  let r: Buffer = Buffer.alloc(0);
  while (!r.includes(head)) {
    m.write(info);
    for (let part; !r.includes(head) && (part = await m.listen(0.5));) r = Buffer.concat([r, part]);
  }
  const at = r.indexOf(head);
  if (at) console.log(`note: ${at} bytes of the application before the reply`);
  r = r.subarray(at);
  while (r.length < 40) r = Buffer.concat([r, await m.recv()]);
  return r;
}

const blockOf = (data: Buffer): Buffer => Buffer.concat([Buffer.alloc(16), data, words(crcWords(data))]);

async function program(m: Machine, at: number, image: Buffer): Promise<void> {
  for (let i = 0; i < image.length; i += 128) await expect(m, `program ${hex(at + i)}`, DONE, 0x31, FLASH + at + i, blockOf(image.subarray(i, i + 128)));
}

/** Resets into the application, whose link starts anew. */
async function leaveRom(m: Machine): Promise<void> {
  await expect(m, 'reset', DONE, 0x50);
}

async function writePage(m: Machine, page: number, data: Buffer): Promise<void> {
  await expect(m, 'erase', DONE, 0x30, ((1 << 16) | (page / PAGE)) >>> 0);
  await program(m, page, data);
}

/** Changes the flash from `old` to `image` through the loader, only the pages that differ. */
export async function reflash(m: Machine, old: Buffer, image: Buffer): Promise<void> {
  await enterRom(m);
  await romInfo(m);
  for (let page = 0; page < FLASH_SIZE; page += PAGE) {
    const data = image.subarray(page, page + PAGE);
    if (!data.equals(old.subarray(page, page + PAGE))) await writePage(m, page, data);
  }
  await leaveRom(m);
  m.link = { ...m.link, unread: Buffer.alloc(0), seq: 0 };
}

/** BOOT0 and NRST start the ROM loader, which programs an empty chip. */
async function mainboardRom(m: Machine): Promise<string> {
  const file = bytes(MAINBOARD);
  const image = filled(file, roundUp(file.length, 16));
  await enterRom(m);
  const r = await romInfo(m);
  check(r.readUInt16BE(37) === DONE, `chip information: ${r.toString('hex')}`);
  await expect(m, 'erase', DONE, 0x30, 256 << 16);
  const bad = blockOf(image.subarray(0, 128));
  bad.fill(0, bad.length - 4);
  await expect(m, 'block with a wrong CRC', REFUSED, 0x31, FLASH, bad);
  await program(m, 0, image);
  const where = Buffer.concat([Buffer.alloc(16), words(FLASH, image.length)]);
  await expect(m, 'check', DONE, 0x32, crcWords(image), where);
  await expect(m, 'bad check', REFUSED, 0x32, crcWords(image) ^ 1, where);
  await leaveRom(m);
  checkDictionary(await m.identify());
  return `${image.length} bytes programmed, application answers after the reset`;
}

/**
 * After the ROM loader the core runs the new flash, not translated old code.
 * The new image is the old one with an endless loop at its entry.
 */
async function newCode(m: Machine): Promise<string> {
  checkDictionary(await m.identify());
  while (await m.listen(0.3));
  const old = filled(bytes(MAINBOARD), FLASH_SIZE);
  const entry = old.readUInt32LE(4) - 1 - FLASH;
  const image = Buffer.from(old);
  image.writeUInt16LE(0xe7fe, entry);
  await reflash(m, old, image);
  m.deadline = now() + 5;
  try {
    await m.identify();
  } catch (e) {
    if (e instanceof TimeoutError) return `entry at ${hex(FLASH + entry)} replaced, the core stays in the loop`;
    throw e;
  }
  throw new Error('the application answers although its entry is a loop');
}

/** BOOT0 and NRST while the application is halted in its idle loop. */
async function romIdle(m: Machine): Promise<string> {
  // The boot loader of the eboard never idles, so the mainboard does halt.
  // Its banners would fill a socket that nobody reads.
  m.discard(7);
  checkDictionary(await m.identify());
  // It gets to the loop. A fast one never falls silent: stats every 5 s.
  await Bun.sleep(300);
  // With both loaders running no core may run. A mainboard that does so
  // stops QEMU when it finds the eboard awake in its idle loop. That needs a
  // reset right after the halt: about one run in three catches the fault.
  for (const soc of ['mainboard', 'eboard']) {
    m.soc = soc;
    await enterRom(m);
  }
  await Bun.sleep(200);
  await m.setInput('nrst', 0, 0);
  await m.setInput('nrst', 0, 1);
  m.soc = 'mainboard';
  m.link = { port: 0, unread: Buffer.alloc(0), seq: 0 };
  return mainboardRom(m);
}

// irq_poll() of Klipper: cpsie i; nop; cpsid i; bx lr. IDLE_COUNTED does the
// same and counts its calls.
//   ldr r1, [pc, #12]; ldr r2, [r1]; adds r2, #1; str r2, [r1]
//   cpsie i; nop; cpsid i; bx lr; .word IDLE_COUNT
const IRQ_POLL = Buffer.from('62b600bf72b67047', 'hex');
const IDLE_COUNT = SRAM + 0x18000; // in the pool for moves, unused before a config
const IDLE_COUNTED = Buffer.concat([new Uint8Array(new Uint16Array([0x4903, 0x680a, 0x3201, 0x600a]).buffer), IRQ_POLL, words(IDLE_COUNT)]);

/** The timers of the eboard end slices of the idle mainboard. */
const idleBoth = (dir: string): Promise<Machine> => both(dir, [...IDLE_SKIP, ...qmpAt(dir), ...gdbAt(dir)], { soc: 'mainboard' });

/** The flash as it is, with a counting irq_poll(), and where that and the new code are. */
function idleImages(): { old: Buffer; counting: Buffer; at: number; end: number } {
  const image = bytes(MAINBOARD);
  const at = image.indexOf(IRQ_POLL);
  check(at >= 0 && image.indexOf(IRQ_POLL, at + 1) < 0, 'irq_poll() is not there once');
  const end = roundUp(image.length, PAGE);
  const old = filled(image, FLASH_SIZE);
  const counting = Buffer.from(old);
  counting.set(branch(at, end), at);
  counting.set(IDLE_COUNTED, end);
  return { old, counting, at, end };
}

/** Rounds of the loop are charged only if its code is the known one. */
async function checkIdle(m: Machine, dir: string, known: boolean): Promise<string> {
  await m.identify();
  const look = async (): Promise<[number, number, number]> => {
    const skipped = await m.counter('idle-skipped-insns', 'mainboard');
    const dump = join(dir, 'word');
    await m.qmp('memsave', { val: IDLE_COUNT, size: 4, filename: dump, 'cpu-index': 0 });
    return [skipped, bytes(dump).readUInt32LE(0), await m.uptime()];
  };
  const was = await look();
  await Bun.sleep(500);
  const [skipped, calls, clocks] = (await look()).map((v, i) => v - was[i]!) as [number, number, number];
  const told = `${skipped} insns charged, ${calls} calls in ${clocks} clocks`;
  check(known ? skipped > 0 && calls === 0 : skipped === 0 && calls > Math.floor(clocks / 1000), told);
  return told;
}

/**
 * The ROM loader changes only the function that the idle loop calls.
 * The page of the loop stays translated, over the reset too.
 */
async function idleNewCode(m: Machine, dir: string): Promise<string> {
  const { old, counting } = idleImages();
  m.discard(7);
  await checkIdle(m, dir, true);
  await reflash(m, old, counting);
  await checkIdle(m, dir, false);
  await reflash(m, counting, old);
  return checkIdle(m, dir, true);
}

/** A debugger writes that function in the running board, and back. */
async function idleDebugger(m: Machine, dir: string): Promise<string> {
  const { old, counting, at, end } = idleImages();
  m.discard(7);
  await checkIdle(m, dir, true);
  const told: string[] = [];
  for (const [image, known] of [[counting, false], [old, true]] as const) {
    // The CPU may not stand on, nor a handler return to, the second half of
    // the insn that is written. An interrupt in irq_poll() returns there.
    await m.until(() => m.stopped(async (g) => {
      if ((await g.reg('xpsr')) & 0x1ff || (await g.reg('pc')) === FLASH + at + 2) return false;
      if (!known) await poke(g, FLASH + end, IDLE_COUNTED);
      await poke(g, FLASH + at, image.subarray(at, at + 4));
      return true;
    }), 0.003);
    told.push(await checkIdle(m, dir, known));
  }
  return told.join('; ');
}

function emptyMainboard(dir: string): Promise<Machine> {
  const app = join(dir, 'empty');
  writeFileSync(app, words(0xffffffff));
  return Machine.open(dir, 'ad5m-mainboard', ['-kernel', app]);
}

export const ROM: Record<string, Case> = {
  mainboard_rom: { start: emptyMainboard, body: mainboardRom },
  rom_new_code: { start: plainMainboard, body: newCode },
  // The loop halts the core only if another one can run.
  rom_idle: { start: (dir) => both(dir, IDLE_SKIP, { soc: 'mainboard' }), body: romIdle },
  idle_new_code: { start: idleBoth, body: idleNewCode },
  idle_debugger: { start: idleBoth, body: idleDebugger },
};
