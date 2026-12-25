#!/usr/bin/env bun
// Boot area of the AD5M eMMC: layout, checks and assembly.
//
// Offsets: ad5m-decomp tools/build/build-stock-reserved-gpt.py and
// docs/board-notes/partition-map.md. The partition tables at sectors 0 and
// 40960 come from tools/image/geometry.ts and are left alone.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { crc32 } from 'node:zlib';
import { options, run, UsageError } from '../image/args.ts';

const USAGE = `bootarea.ts pack --boot0 F --toc1 F --toc1-backup F --env F --out DIR
    writes DIR/boot-area.bin (the first 36 MiB without the partition
    tables), DIR/env.bin and DIR/layout.json for the image builder
bootarea.ts own --loader F --uboot F --env TEXT [--optee F] --out DIR
    the same three files from our own loader and U-Boot, see own/build.sh
bootarea.ts overlay --area DIR --qemu-io F --qemu-img F IMAGE OVERLAY
    makes a new qcow2 OVERLAY over IMAGE with the boot area in it;
    IMAGE is not written`;

const SECTOR = 512;
const RESERVED_SECTORS = 73_728;

const LBA_BOOT0 = 16;
const LBA_BOOT0_BACKUP = 256;
const LBA_SDMMC_ARG = 24_504;
const LBA_TOC1 = 24_576;
const LBA_TOC1_BACKUP = 32_800;
const LBA_LOGICAL_GPT = 40_960;
const LBA_ENV = 142_604;
const LBA_ENV_REDUND = 144_652;
const ENV_SIZE = 2048 * SECTOR;

export const STAMP = 0x5f0a6c39;
const TOC1_MAGIC = 'sunxi-package';
const TOC1_WORD = 0x89119800;
const TOC1_DATA = 0x800;
const TOC1_ITEM = 368;
const UBOOT_BASE = 0x43000000;
const OPTEE_BASE = 0x41b00000;
/** Forge-X looks for it here (t113-profilectl, optee_supported). */
const OPTEE_OFFSET = 968_704;
const ENV_SLOT = 0x20000;

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

export interface Part {
  name: string;
  file: string;
  file_offset: number;
  sector: number;
  size: number;
  sha256: string;
}

/** The sum of the little-endian words, 32 bits of it. */
export function wordSum(data: Buffer): number {
  if (data.length % 4) throw new Error(`${data.length} bytes are not whole words`);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum = (sum + data.readUInt32LE(i)) >>> 0;
  return sum;
}

function checkSum(what: string, data: Buffer, at: number): void {
  const total = data.readUInt32LE(at);
  if (total !== (wordSum(data) - total + STAMP) >>> 0) throw new Error(`${what}: bad checksum`);
}

/** Throws unless `data` is an image that the boot ROM accepts. */
export function checkBoot0(data: Buffer): void {
  if (data.length < 20 || data.toString('latin1', 4, 12) !== 'eGON.BT0') throw new Error('boot0: no eGON header');
  const length = data.readUInt32LE(16);
  if (length !== data.length || length % SECTOR) throw new Error(`boot0: header says ${length} bytes, file has ${data.length}`);
  checkSum('boot0', data, 12);
}

/** struct sbrom_toc1_head_info: name[16], magic, add_sum, ..., valid_len. */
export function checkToc1(data: Buffer): void {
  if (data.length < 64 || data.toString('latin1', 0, TOC1_MAGIC.length) !== TOC1_MAGIC) throw new Error('toc1: no sunxi-package header');
  const length = data.readUInt32LE(0x24);
  if (length !== data.length) throw new Error(`toc1: header says ${length} bytes, file has ${data.length}`);
  checkSum('toc1', data, 0x14);
}

const words = (data: Buffer, at: number, values: readonly number[]): void => values.forEach((v, i) => data.writeUInt32LE(v, at + 4 * i));

/** Tuning record that U-Boot keeps before the package: not calibrated. */
function sdmmcArg(): Buffer {
  const rec = Buffer.alloc(0x7c);
  rec.write('sdmmc_arg', 0, 'latin1');
  rec.writeUInt32LE(1, 0x10);
  rec.write('acmm', 0x14, 'latin1');
  words(rec, 0x18, [0, rec.length]);
  rec.fill(0xff, 0x30, 0x60);
  rec.fill(0xff, 0x61, 0x65);
  rec[0x6b] = 8; // bus width
  rec.writeUInt32LE(rec.reduce((a, b) => a + b, 0), 0x18);
  return rec;
}

/** Fills in length and checksum of the eGON header that the loader brings. */
export function makeBoot0(code: Buffer): Buffer {
  const data = Buffer.alloc(Math.ceil(code.length / SECTOR) * SECTOR);
  code.copy(data);
  words(data, 12, [STAMP, data.length]);
  data.writeUInt32LE(wordSum(data), 12);
  return data;
}

/** Package with U-Boot, and OP-TEE behind it: sbrom_toc1_head_info and
 *  sbrom_toc1_item_info of U-Boot's include/private_toc.h. */
export function makeToc1(uboot: Buffer, optee?: Buffer): Buffer {
  const items = [{ name: 'u-boot', offset: TOC1_DATA, content: uboot, base: UBOOT_BASE }];
  if (optee) {
    if (TOC1_DATA + uboot.length > OPTEE_OFFSET) throw new Error(`U-Boot reaches past ${OPTEE_OFFSET}, where OP-TEE is`);
    items.push({ name: 'optee', offset: OPTEE_OFFSET, content: optee, base: OPTEE_BASE });
  }
  const last = items.at(-1)!;
  const data = Buffer.alloc(Math.ceil((last.offset + last.content.length) / SECTOR) * SECTOR);
  data.write(TOC1_MAGIC, 0, 'latin1');
  words(data, 16, [TOC1_WORD, STAMP, 0, 0, items.length, data.length, 0, 0]);
  data.write('MIE;', 60, 'latin1');
  items.forEach(({ name, offset, content, base }, i) => {
    content.copy(data, offset);
    const at = 64 + i * TOC1_ITEM;
    data.write(name, at, 'latin1');
    words(data, at + 64, [offset, content.length, 0, 3, base, 0]);
    data.write('IIE;', at + TOC1_ITEM - 4, 'latin1');
  });
  data.writeUInt32LE(wordSum(data), 0x14);
  return data;
}

/** U-Boot redundant environment: CRC, flag byte, name=value strings. */
export function makeEnv(text: string): Buffer {
  const lines = text.split(/\r\n|\r|\n/).filter((s) => s && !s.startsWith('#'));
  const bad = lines.find((s) => !s.includes('=') || /[^\0-\x7f]/.test(s));
  if (bad !== undefined) throw new Error(`env: not name=value: ${bad}`);
  const strings = Buffer.from(`${lines.join('\0')}\0\0`, 'latin1');
  if (strings.length > ENV_SLOT - 5) throw new Error('env: too long');
  const env = Buffer.alloc(ENV_SIZE);
  strings.copy(env, 5);
  env.writeUInt32LE(crc32(env.subarray(5, ENV_SLOT)), 0);
  env[4] = 1;
  return env;
}

interface Area {
  boot0: Buffer;
  toc1: Buffer;
  backup: Buffer;
  env: Buffer;
  /** Then OP-TEE is an entry of its own in layout.json, so that
   *  tools/image/boot-area.tsv names it with its own licence and hash. */
  opteeAt?: number | undefined;
}

export function writeArea(out: string, { boot0, toc1, backup, env, opteeAt }: Area): void {
  checkBoot0(boot0);
  checkToc1(toc1);
  checkToc1(backup);
  if (env.length !== ENV_SIZE) throw new Error(`env: ${env.length} bytes instead of ${ENV_SIZE}`);
  const parts: [name: string, lba: number, data: Buffer, end: number][] = [
    ['boot0', LBA_BOOT0, boot0, LBA_BOOT0_BACKUP],
    ['boot0-backup', LBA_BOOT0_BACKUP, boot0, LBA_SDMMC_ARG],
    ['sdmmc_arg', LBA_SDMMC_ARG, sdmmcArg(), LBA_TOC1],
    ['toc1', LBA_TOC1, toc1, LBA_TOC1_BACKUP],
    ['toc1-backup', LBA_TOC1_BACKUP, backup, LBA_LOGICAL_GPT],
  ];
  const area = Buffer.alloc(RESERVED_SECTORS * SECTOR);
  const layout: Part[] = [];
  const add = (name: string, file: string, file_offset: number, sector: number, data: Buffer): void => {
    layout.push({ name, file, file_offset, sector, size: data.length, sha256: sha256(data) });
  };
  for (const [name, lba, data, end] of parts) {
    if (lba * SECTOR + data.length > end * SECTOR) throw new Error(`${name} does not fit before sector ${end}`);
    data.copy(area, lba * SECTOR);
    const piece = (what: string, from: number, to: number): void => {
      const sector = lba + from / SECTOR;
      add(what, 'boot-area.bin', sector * SECTOR, sector, data.subarray(from, to));
    };
    if (opteeAt && name.startsWith('toc1')) {
      piece(name, 0, opteeAt);
      piece(name.replace('toc1', 'optee'), opteeAt, opteeAt + data.readUInt32LE(64 + TOC1_ITEM + 68));
    } else piece(name, 0, data.length);
  }
  add('env', 'env.bin', 0, LBA_ENV, env);
  add('env-redund', 'env.bin', 0, LBA_ENV_REDUND, env);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'boot-area.bin'), area);
  writeFileSync(join(out, 'env.bin'), env);
  writeFileSync(join(out, 'layout.json'), `${JSON.stringify(layout, null, 2)}\n`);
}

function program(command: string[], timeout: number): string {
  const { success, stdout, stderr } = Bun.spawnSync(command, { timeout, killSignal: 'SIGKILL' });
  if (!success) throw new Error(`${command[0]} failed: ${stdout}${stderr}`);
  return stdout.toString();
}

/** Makes a new qcow2 `file` over `image` with the boot area in it. */
export function overlay(o: { area: string; qemuIo: string; qemuImg: string; image: string; file: string }): void {
  const layout = JSON.parse(readFileSync(join(o.area, 'layout.json'), 'utf8')) as Part[];
  if (existsSync(o.file)) throw new Error(`${o.file} exists`);
  // The card model wants a power of two; the guest sees unused space.
  program([o.qemuImg, 'create', '-q', '-f', 'qcow2', '-F', 'raw', '-b', realpathSync(o.image), o.file, '8G'], 30_000);
  const made: string[] = [];
  try {
    const commands = layout.flatMap((part) => {
      const data = readFileSync(join(o.area, part.file)).subarray(part.file_offset, part.file_offset + part.size);
      if (sha256(data) !== part.sha256) throw new Error(`${part.name}: wrong hash`);
      const piece = `${o.file}.${part.name}`;
      const whole = Buffer.alloc(Math.ceil(data.length / SECTOR) * SECTOR);
      data.copy(whole);
      made.push(piece);
      writeFileSync(piece, whole);
      return ['-c', `write -s ${piece} ${part.sector * SECTOR} ${whole.length}`];
    });
    const said = program([o.qemuIo, '-f', 'qcow2', ...commands, o.file], 60_000);
    if (said.split('wrote ').length - 1 !== layout.length) throw new Error(`qemu-io failed: ${said}`);
  } finally {
    for (const piece of made) rmSync(piece, { force: true });
  }
}

const NAMED = { type: 'string' } as const;

function main([command, ...args]: string[]): number {
  if (command === 'pack') {
    const a = options(args, { boot0: NAMED, toc1: NAMED, 'toc1-backup': NAMED, env: NAMED, out: NAMED }, ['boot0', 'toc1', 'toc1-backup', 'env', 'out']);
    writeArea(a.out!, { boot0: readFileSync(a.boot0!), toc1: readFileSync(a.toc1!), backup: readFileSync(a['toc1-backup']!), env: readFileSync(a.env!) });
  } else if (command === 'own') {
    const a = options(args, { loader: NAMED, uboot: NAMED, env: NAMED, optee: NAMED, out: NAMED }, ['loader', 'uboot', 'env', 'out']);
    const toc1 = makeToc1(readFileSync(a.uboot!), a.optee === undefined ? undefined : readFileSync(a.optee));
    writeArea(a.out!, { boot0: makeBoot0(readFileSync(a.loader!)), toc1, backup: toc1, env: makeEnv(readFileSync(a.env!, 'utf8')), opteeAt: a.optee === undefined ? undefined : OPTEE_OFFSET });
  } else if (command === 'overlay') {
    let at = args.length;
    try {
      at = args.length - parseArgs({ args, options: { area: NAMED, 'qemu-io': NAMED, 'qemu-img': NAMED }, allowPositionals: true }).positionals.length;
    } catch (e) {
      throw new UsageError(e instanceof Error ? e.message : String(e));
    }
    const a = options(args.slice(0, at), { area: NAMED, 'qemu-io': NAMED, 'qemu-img': NAMED }, ['area', 'qemu-io', 'qemu-img']);
    const [image, file, ...more] = args.slice(at);
    if (image === undefined || file === undefined || more.length) throw new UsageError('needed: IMAGE and OVERLAY');
    overlay({ area: a.area!, qemuIo: a['qemu-io']!, qemuImg: a['qemu-img']!, image, file });
  } else throw new UsageError('needed: pack, own or overlay');
  return 0;
}

if (import.meta.main) await run(USAGE, main);
