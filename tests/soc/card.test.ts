// The eMMC and its host SMHC0: how the card is found, how it is read, and how
// long a transfer takes. AD5M_QEMU selects the binary.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { closeSync, ftruncateSync, openSync, writeSync } from 'node:fs';
import type { Twin } from '../lib/twin.ts';
import { available, closeAll, DRAM, Machine, newDirectory, words } from './machine.ts';

const SMHC = 0x04020000;
const CLOCK = 0x02001830; // SMHC0_CLK_REG of the CCU
const BIT31 = 0x80000000;
// Of a command: a short answer, a long one, a short one with data.
const [SHORT, LONG, DATA] = [1 << 6, (1 << 6) | (1 << 7), (1 << 6) | (1 << 9)];
/** The argument of CMD6 that writes a byte of the EXT_CSD. */
const byteOf = (index: number, value: number): number => (3 << 24) | (index << 16) | (value << 8);
const [BUS_WIDTH, HS_TIMING, CARD_TYPE] = [183, 185, 196];

afterEach(closeAll);

/** Sends a command and returns the raw interrupts right after it. */
async function send(q: Machine, command: number, argument: number, flags: number): Promise<number> {
  await q.w(SMHC + 0x38, 0xffffffff);
  await q.w(SMHC + 0x1c, argument);
  await q.w(SMHC + 0x18, BIT31 | flags | command);
  return q.r(SMHC + 0x38);
}

/** A machine with an eMMC in the transfer state, and its sector 1. */
async function card(...args: string[]): Promise<{ q: Machine; twin: Twin; sector: Buffer }> {
  const [image, sector] = [`${newDirectory()}/emmc`, randomBytes(512)];
  const file = openSync(image, 'w');
  ftruncateSync(file, 4 * 2 ** 30);
  writeSync(file, sector, 0, 512, 512);
  closeSync(file);
  const [q, twin] = await Machine.withTwin(['-drive', `if=sd,index=0,format=raw,snapshot=on,file=${image}`, ...args]);
  await q.w(SMHC, 0x30);
  await send(q, 0, 0, 0);
  for (let i = 0; i < 5; i++) {
    await send(q, 1, 0x40ff8080, SHORT);
    if ((await q.r(SMHC + 0x20)) >= BIT31) break;
    await q.step(20_000_000);
  }
  expect(await q.r(SMHC + 0x20)).toBeGreaterThanOrEqual(BIT31);
  expect(await send(q, 2, 0, LONG)).toBe(4);
  await send(q, 3, 1 << 16, SHORT);
  await send(q, 7, 1 << 16, SHORT);
  return { q, twin, sector };
}

describe.skipIf(!available)('the eMMC', () => {
  test('is read through a descriptor in memory', async () => {
    const { q, twin, sector } = await card();
    // CMD2 is illegal once the card is selected: no answer.
    expect(await send(q, 2, 0, LONG)).toBe(0x104);
    const [descriptor, buffer] = [DRAM + (3 << 15), DRAM + (7 << 15) - 256];
    for (const [i, word] of [BIT31 | 0xc, 512, buffer >> 2, 0].entries()) await q.w(descriptor + 4 * i, word);
    await q.w(SMHC + 0x84, descriptor >> 2);
    await q.w(SMHC + 0x14, 512);
    await q.w(SMHC + 0x80, 0x82);
    expect(twin.dram()).toEqual(new Map());
    expect(await send(q, 17, 1, DATA)).toBe(0xc);
    expect(twin.dram()).toEqual(new Map([[3, 1], [6, 1], [7, 1]]));
    expect(await q.read(buffer, 512)).toEqual(sector);
    expect(await q.r(descriptor)).toBeLessThan(BIT31);
    // The descriptor is used up: the next read must fail, not hang.
    expect((await send(q, 17, 1, DATA)) & (1 << 9)).not.toBe(0);
  });

  // Module clock, HS_TIMING, two edges, clock of the card and mode, as in the
  // tuning table of Forge-X.
  const [GATE, PERIPH0_2X] = [BIT31, 2 << 24];
  test('takes the time of the bus for 128 KiB in each mode, to the nanosecond', async () => {
    const { q, twin } = await card('-M', 'emmc=hs200', '-global', 't113-smhc.timing=on');
    const [descriptors, size, page] = [DRAM + 0x1000, 128 << 10, 4096];
    await q.w(SMHC + 0x84, descriptors >> 2);
    await q.w(SMHC + 0x14, size);
    await q.w(SMHC + 0x80, 0x82);
    await q.w(SMHC + 0x5c, BIT31);
    await send(q, 6, byteOf(BUS_WIDTH, 1), SHORT);
    for (const [divider, timing, ddr, khz, mode] of [
      [(1 << 8) | 11, 2, 0, 25_000, 3], [11, 1, 0, 50_000, 1], [5, 2, 0, 100_000, 3], [3, 2, 0, 150_000, 3], [5, 1, 1, 50_000, 2],
    ] as const) {
      await q.w(CLOCK, GATE | PERIPH0_2X | divider);
      await send(q, 6, byteOf(HS_TIMING, timing), SHORT);
      await send(q, 6, byteOf(BUS_WIDTH, ddr ? 5 : 1), SHORT);
      await q.w(SMHC, 0x30 | (ddr << 10));
      await q.w(SMHC + 0x04, ddr);
      await q.w(SMHC + 0x0c, 1);
      const clocks = 256 * (18 + (ddr ? 512 : 1024));
      for (const write of [0, 1]) {
        const count = size / page;
        await q.write(descriptors, words(...Array.from({ length: count }, (_, i) => [BIT31 | (i === count - 1 ? 1 << 2 : 0), page, (DRAM + (1 << 20)) >> 2, (descriptors + 16 * i + 16) >> 2]).flat()));
        const ns = Math.floor((clocks * 1e6) / khz) + 100_000 + write * 128 * 32_000;
        const seen = [await send(q, write ? 25 | (1 << 10) : 18, 0, DATA | (1 << 12))];
        for (const step of [ns - 1, 1]) {
          await q.step(step);
          seen.push(await q.r(SMHC + 0x38));
        }
        expect({ khz, ddr, write, seen }).toEqual({ khz, ddr, write, seen: [4, 4, (1 << 14) | 0xc] });
      }
      await q.step(5_000_000);
      expect(await twin.state()).toMatchObject({ emmc_khz: khz, emmc_mode: mode });
    }
  });

  test.each([['hs200', 0], ['legacy', 1 << 7]] as const)('emmc=%s answers the switch to HS200 with error %d', async (chip, error) => {
    const { q } = await card('-M', `emmc=${chip}`);
    await send(q, 6, byteOf(HS_TIMING, 2), SHORT);
    await send(q, 13, 1 << 16, SHORT);
    expect((await q.r(SMHC + 0x20)) & (1 << 7)).toBe(error);
  });

  // What the stock kernel reads, selects and tunes with. Without the option the
  // card offers high speed only and knows no CMD21.
  test.each([['without the option', [], 0x03], ['emmc=hs200', ['-M', 'emmc=hs200'], 0x17]] as const)('offers its modes: %s', async (_, args, kind) => {
    const { q } = await card(...args);
    await q.w(SMHC, 0x10);
    await q.w(SMHC + 0x14, 512);
    await send(q, 8, 0, DATA);
    const ext: number[] = [];
    for (let i = 0; i < 128; i++) ext.push(await q.r(SMHC + 0x200));
    expect(words(...ext)[CARD_TYPE]).toBe(kind);
    await send(q, 6, byteOf(BUS_WIDTH, 1), SHORT);
    await send(q, 6, byteOf(HS_TIMING, 2), SHORT);
    await q.w(SMHC + 0x10, 64);
    await q.w(SMHC + 0x14, 64);
    const status = await send(q, 21, 0, DATA);
    if (kind === 0x17) {
      expect(status).toBe(4);
      expect(await q.r(SMHC + 0x200)).toBe(0x00ff0fff);
    } else {
      expect(status & (1 << 8)).not.toBe(0);
    }
  });
});
