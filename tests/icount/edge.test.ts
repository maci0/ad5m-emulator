// The delay loop that a helper runs in one go (patch 0211), with a function that
// has only its first word in a page: edge.S.
//
// Skipped without the emulator (AD5M_QEMU).
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { until } from '../lib/wait.ts';

const QEMU = process.env.AD5M_QEMU ?? join(import.meta.dir, '../../build/native/qemu-system-arm');
const WORDS = 8;
const LOOP = 0x90000100;
const WAIT = 0x90001ffc;
const SECOND = 0x90003ffc;
const TICKS = 24_000;
/** Insns of one round, and of the last with the branch out and the next read of PMCCNTR. */
const ROUND = 28;
const LAST = 30;

/** edge.S: what is in it, by its place. The rest is zero. */
const PARTS: readonly (readonly [number, string])[] = [
  [0x0, `
    000000ea 00000000 0300a0e3 110f8eee 0c008fe2 00f32ee1 d30100e3 00f06fe1 6e0060e1 550f8fe2 100f0cee cc008fe2
    0f0c80e2 4214a0e3 052aa0e3 043090e4 043081e4 042052e2 fbffff1a 4304a0e3 f0119fe5 0020a0e3 023a81e1 023180e7
    012082e2 010a52e3 faffff1a d8119fe5 013081e3 d4219fe5 003082e5 d0319fe5 0520a0e3 043081e4 013a83e2 012052e2
    fbffff1a 0010a0e3 501f02ee 100f02ee 0110a0e3 101f03ee 171f08ee 101f11ee 011081e3 101f01ee 6ff07ff5 0110a0e3
    1c1f09ee 0211a0e3 3c1f09ee 84d19fe5 84719fe5 f060a0e3 04808fe2 0e5f51ec 17ff2fe1 e8001fe5 000050e3 0b00000a
    68119fe5 68219fe5 020050e3 64119f05 64219f05 003092e5 013083e3 003082e5 4ff07ff5 371f08ee 4ff07ff5 6ff07ff5
    38119fe5 002091e5 0c2091e5 34119fe5 002091e5 0c2091e5 0000a0e3 10000de5 0c000de5 08000de5 04000de5 00008de5
    0040a0e3 14619fe5 48808fe2 6ff07ff5 0e5f51ec 1d9f19ee 17ff2fe1 00f020e3 00f020e3 00f020e3 00f020e3 00f020e3
    020000ea 010000ea 000000ea 020000ea 00a0a0e3 00b0e0e3 040000ea 1daf19ee 50bf16ee 010000ea 1daf19ee 00b0a0e3
    6ff07ff5 0e2f53ec 09a04ae0 052042e0 90c09fe5 a8909fe5 0b40a0e1 110000eb 0a40a0e1 0f0000eb 0240a0e1 0d0000eb
    00409ce5 000054e3 05404410 090000eb 10401ce5 070000eb 0c401ce5 050000eb 08401ce5 030000eb 04401ce5 010000eb
    03f020e3 fdffffea 0830a0e3 644ea0e1 0f0004e2 0a0050e3 30008032 57008022 000089e5 013053e2 f7ffff1a 2000a0e3
    000089e5 1eff2fe1 0e0c0000 00000143 00240043 3e000042 00080244 00010090 fc1f0090 04000143 fc3f0090 0c000143
    c05d0000 000c5002
  `],
  [0x1100, `
    0d00a0e1 bc0700eb 000050e3 00309d05 0030a013 053043e0 060053e1 0000002a f6ffffea 18ff2fe1 6ff07ff5 0e0f51ec
    1eff2fe1
  `],
  [0x2ffc, `
    2c309fe5 003093e5 000053e3 0600000a 10402de9 0040a0e1 003093e5 33ff2fe1 000084e5 0000a0e3 1080bde8 0000e0e3
    1eff2fe1 34200090 38200090 fc3f0090
  `],
  [0x4ffc, `
    0c309fe5 10402de9 003093e5 33ff2fe1 1080bde8 14400090 28010090
  `],
];

function guest(what: 0 | 1 | 2): Buffer {
  const image = Buffer.alloc(0x6000);
  for (const [at, words] of PARTS) Buffer.from(words.replace(/\s/g, ''), 'hex').copy(image, at);
  image.writeUInt32LE(what, 4);
  return image;
}

let dir: string;
let qemu: Child | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-edge-'));
});
afterEach(async () => {
  if (qemu) await stop(qemu);
  qemu = undefined;
  rmSync(dir, { recursive: true });
});

async function run(what: 0 | 1 | 2): Promise<{ ifar: number; insns: number; ticks: number; seen: number; stack: number[] }> {
  writeFileSync(join(dir, 'guest'), guest(what));
  const out = join(dir, 'out');
  qemu = start([
    QEMU, '-M', 'ad5m', '-display', 'none', '-monitor', 'none', '-nic', 'none', '-serial', `file:${out}`,
    '-icount', 'shift=0,sleep=on,catchup=on', '-kernel', join(dir, 'guest'),
  ]);
  const alive = mustRun(qemu);
  const text = await until('the answer', () => {
    alive();
    const got = existsSync(out) ? readFileSync(out, 'latin1') : '';
    return got.length >= 9 * WORDS && got;
  }, 30);
  const [ifar = -1, insns = -1, ticks = -1, seen = -1, ...stack] = text.trim().split(' ').map((word) => Number.parseInt(word, 16));
  return { ifar, insns, ticks, seen, stack };
}

const there = existsSync(QEMU);

test.skipIf(!there)('functions across the end of a page: whole rounds, up to the first that sees the time', async () => {
  const { ifar, insns, seen, stack } = await run(0);
  expect(ifar).toBe(0);
  expect((insns - LAST) % ROUND).toBe(0);
  // Exactly: a round is 0.67 ticks of 24 MHz.
  expect(seen).toBe(TICKS);
  expect(stack).toEqual([0x44020800, WAIT + 32, 0, LOOP + 8]);
}, 60_000);

test.skipIf(!there)('the first function aborts in the first round if its first word is execute-never', async () => {
  const { ticks, ...rest } = await run(1);
  // bx, mov, bl, then in the handler b, mrc.
  expect(rest).toEqual({ ifar: WAIT, insns: 5, seen: 0, stack: [0, 0, 0, 0] });
  expect(ticks).toBeLessThanOrEqual(1);
}, 60_000);

test.skipIf(!there)('and so does the second', async () => {
  const { ticks, ...rest } = await run(2);
  expect(rest).toEqual({ ifar: SECOND, insns: 13, seen: 0, stack: [0, 0, 0, LOOP + 8] });
  expect(ticks).toBeLessThanOrEqual(1);
}, 60_000);
