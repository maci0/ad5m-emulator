// The boot area that tools/bootchain/bootarea.ts makes, without a build.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { checkBoot0, checkToc1, makeBoot0, makeEnv, makeToc1, type Part, writeArea } from '../../tools/bootchain/bootarea.ts';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-bootarea-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const LOADER = Buffer.alloc(3000, 7);
LOADER.write('eGON.BT0', 4, 'latin1');
const UBOOT = Buffer.alloc(5001, 1);
const OPTEE = Buffer.alloc(777, 2);
const OPTEE_AT = 968_704;

test('every entry of layout.json has the size and the hash of its bytes', () => {
  const toc1 = makeToc1(UBOOT, OPTEE);
  writeArea(dir, { boot0: makeBoot0(LOADER), toc1, backup: toc1, env: makeEnv('# note\na=1\n\nb=2=3\n'), opteeAt: OPTEE_AT });
  const layout = JSON.parse(readFileSync(join(dir, 'layout.json'), 'utf8')) as Part[];
  expect(layout.map((p) => [p.name, p.sector])).toEqual([
    ['boot0', 16],
    ['boot0-backup', 256],
    ['sdmmc_arg', 24_504],
    ['toc1', 24_576],
    ['optee', 26_468],
    ['toc1-backup', 32_800],
    ['optee-backup', 34_692],
    ['env', 142_604],
    ['env-redund', 144_652],
  ]);
  const bytes = (p: Part): Buffer => readFileSync(join(dir, p.file)).subarray(p.file_offset, p.file_offset + p.size);
  for (const p of layout) expect([p.name, createHash('sha256').update(bytes(p)).digest('hex')]).toEqual([p.name, p.sha256]);
  expect(bytes(layout[4]!).equals(OPTEE)).toBe(true);
  const env = bytes(layout[7]!);
  expect(env.subarray(4, 15).toString('latin1')).toBe('\x01a=1\0b=2=3\0');
  expect(env.readUInt32LE(0)).toBe(crc32(env.subarray(5, 0x20000)));
});

test('a changed byte, a wrong length and another file are refused', () => {
  const [boot0, toc1] = [makeBoot0(LOADER), makeToc1(UBOOT)];
  for (const [what, check, data] of [['boot0', checkBoot0, boot0], ['toc1', checkToc1, toc1]] as const) {
    const changed = Buffer.from(data);
    changed[100]! ^= 1;
    expect(() => check(changed)).toThrow(`${what}: bad checksum`);
    expect(() => check(data.subarray(0, 1024))).toThrow(`${what}: header says ${data.length} bytes, file has 1024`);
    expect(() => check(Buffer.alloc(1024))).toThrow(`${what}: no `);
  }
});

test('what does not fit is refused', () => {
  expect(() => makeToc1(Buffer.alloc(OPTEE_AT), OPTEE)).toThrow('where OP-TEE is');
  expect(() => makeEnv('a=1\nb\n')).toThrow('env: not name=value: b');
  expect(() => makeEnv('ä=1\n')).toThrow('env: not name=value');
  expect(() => makeEnv(`a=${'x'.repeat(0x20000)}`)).toThrow('env: too long');
  const boot0 = makeBoot0(Buffer.concat([LOADER, Buffer.alloc(240 * 512)]));
  const toc1 = makeToc1(UBOOT);
  expect(() => writeArea(dir, { boot0, toc1, backup: toc1, env: makeEnv('a=1') })).toThrow('boot0 does not fit before sector 256');
});
