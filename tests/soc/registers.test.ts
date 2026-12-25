// Register-level checks of the T113 models: clocks, pins, timers, DMA, serial
// line, touch, heat, and what a saved machine keeps. The hosts for USB are in
// usb-hosts.test.ts, the one for the eMMC in card.test.ts. AD5M_QEMU selects the
// binary, default build/native/qemu-system-arm.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { Ad5mBootStage } from '../../web/src/twin/layout.gen.ts';
import { Connection } from '../lib/connection.ts';
import { until } from '../lib/wait.ts';
import { available, closeAll, DRAM, Machine, newDirectory, words } from './machine.ts';

const [PIO, CCU, WDT, SID] = [0x02000000, 0x02001000, 0x020500a0, 0x03006000];
const [DMAC, HWLOCK, THS, TPADC] = [0x03002000, 0x03005000, 0x02009400, 0x02009c00];
const [IOMMU, RTC, UART3] = [0x02010000, 0x07090000, 0x02500c00];
const BIT31 = 0x80000000;

afterEach(closeAll);

/** 30 MHz / 16 / 16 = 117187 baud: 85334 ns for a byte. */
async function setBaud(q: Machine): Promise<void> {
  await q.w(UART3 + 0x0c, 0x83);
  await q.w(UART3, 16);
  await q.w(UART3 + 0x0c, 0x03);
}
const BYTE_NS = 85_334;

async function send(q: Machine, text: string): Promise<void> {
  for (const byte of Buffer.from(text)) await q.w(UART3, byte);
}

describe.skipIf(!available)('registers of the T113', () => {
  test('a byte access changes one byte', async () => {
    const q = await Machine.start();
    for (const reg of [0x03000100, PIO + 0x30]) {
      await q.w(reg, 0x11223344);
      expect(await q.byte(reg + 2)).toBe(0x22);
      expect(await q.half(reg + 2)).toBe(0x1122);
      await q.cmd(`writeb 0x${(reg + 1).toString(16)} 0x55`);
      expect(await q.r(reg)).toBe(0x11225544);
    }
  });

  // With 1K pages a DACR write of the kernel empties the TLB. A saved machine
  // names the page size unless it is 1K.
  test('the cores have pages of 4K', async () => {
    const [q, state] = [await Machine.start(), `${newDirectory()}/state`];
    await q.save(state);
    const [head, file] = [Buffer.alloc(4096), openSync(state, 'r')];
    readSync(file, head);
    closeSync(file);
    const name = 'configuration/target-page-bits';
    const at = head.indexOf(name);
    expect(at).toBeGreaterThan(0);
    // Behind the name comes the version.
    expect(head.readUInt32BE(at + name.length + 4)).toBe(12);
  });

  test('the counters of the IOMMU are cleared at once: the driver waits for it', async () => {
    const q = await Machine.start();
    await q.w(IOMMU + 0x210, 1);
    expect(await q.r(IOMMU + 0x210)).toBe(0);
  });

  test('the lock of a PLL follows its enable bit', async () => {
    const q = await Machine.start();
    const locked = async (): Promise<boolean> => ((await q.r(CCU)) & (1 << 28)) !== 0;
    expect(await locked()).toBe(true);
    await q.w(CCU, (await q.r(CCU)) & ~BIT31);
    expect(await locked()).toBe(false);
  });

  test('the SID reads a fuse word', async () => {
    const q = await Machine.start();
    await q.w(SID + 0x40, (4 << 16) | (0xac << 8) | 2);
    expect((await q.r(SID + 0x40)) & 3).toBe(0);
    expect(await q.r(SID + 0x60)).toBe(await q.r(SID + 0x204));
  });

  test('a hardware spinlock is taken by a read', async () => {
    const q = await Machine.start();
    const lock = HWLOCK + 0x100 + 4 * 5;
    expect([await q.r(lock), await q.r(lock)]).toEqual([0, 1]);
    expect(await q.r(HWLOCK + 0x10)).toBe(1 << 5);
    await q.w(lock, 0);
    expect(await q.r(lock)).toBe(0);
  });

  test('the RTC keeps the time that it is given', async () => {
    const q = await Machine.start(['-rtc', 'base=2026-01-02T03:04:05,clock=vm']);
    expect(await q.r(RTC + 0x10)).toBe(20455 + 1);
    expect(await q.r(RTC + 0x14)).toBe((3 << 16) | (4 << 8) | 5);
    await q.w(RTC + 0x10, 100);
    await q.w(RTC + 0x14, (23 << 16) | (59 << 8) | 59);
    await q.step(2e9);
    expect(await q.r(RTC + 0x10)).toBe(101);
    expect(await q.r(RTC + 0x14)).toBe(1);
  });

  test('an output, a pull-up and an interrupt of the pins', async () => {
    const q = await Machine.start();
    const bank = PIO + 0x30; // B
    await q.w(bank, 0xfffffff1); // PB0 output
    await q.w(bank + 0x10, 1);
    expect(await q.r(bank + 0x10)).toBe(1);
    // PB1 as an interrupt on both edges; the pull-up makes the edge.
    await q.w(PIO + 0x220, 4 << 4);
    await q.w(bank, 0xffffffe1);
    await q.w(PIO + 0x234, 0xffffffff);
    await q.w(bank + 0x24, 1 << 2);
    expect(await q.r(PIO + 0x234)).toBe(2);
    await q.w(PIO + 0x234, 2);
    expect(await q.r(PIO + 0x234)).toBe(0);
  });

  test('the watchdog needs its key, and its interrupt comes in time', async () => {
    const q = await Machine.start();
    await q.w(WDT + 0x18, 1); // no key: ignored
    expect(await q.r(WDT + 0x18)).toBe(0);
    await q.w(WDT + 0x14, 0x16aa0002);
    await q.w(WDT + 0x18, 0x16aa0011); // 1 s
    await q.step(900_000_000);
    await q.w(WDT + 0x10, (0xa57 << 1) | 1);
    await q.step(900_000_000);
    expect(await q.r(WDT + 4)).toBe(0);
    await q.step(200_000_000);
    expect(await q.r(WDT + 4)).toBe(1);
  });
});

describe.skipIf(!available)('the DMA controller', () => {
  const MEMORY = 1 | (2 << 9);
  const END = 0xfffff800;

  test('a chain of two copies', async () => {
    const q = await Machine.start();
    const [src, dst, lli] = [DRAM + 0x10000, DRAM + 0x20000, DRAM + 0x30000];
    const data = Buffer.from(Array.from({ length: 8192 }, (_, i) => i & 0xff));
    await q.write(src, data);
    const [config, half] = [MEMORY | (MEMORY << 16), data.length / 2];
    await q.write(lli, words(config, src, dst, half, 8, lli + 0x20, 0, 0, config, src + half, dst + half, half, 8, END));
    await q.w(DMAC, 4 << 8);
    await q.w(DMAC + 0x188, lli);
    await q.w(DMAC + 0x180, 1);
    await q.step(1);
    expect(await q.read(dst, data.length)).toEqual(data);
    expect(await q.r(DMAC + 0x10)).toBe(7 << 8);
    expect(await q.r(DMAC + 0x30)).toBe(0);
  });

  test('its traffic in the DRAM', async () => {
    const [q, twin] = await Machine.withTwin();
    expect(twin.dram()).toEqual(new Map());
    // Blocks 8 and 9 to the end of block 20 and one byte of block 21, then the
    // last block of the DRAM to a port of the SRAM.
    const lli = DRAM + (5 << 15);
    await q.write(lli, words(
      MEMORY | (MEMORY << 16), DRAM + (9 << 15) - 4096, DRAM + (21 << 15) - 8191, 8192, 8, lli + 0x20, 0, 0,
      MEMORY | ((MEMORY | (1 << 8)) << 16), DRAM + (4095 << 15), 0x00020000, 64, 8, END,
    ));
    expect(twin.dram()).toEqual(new Map());
    await q.w(DMAC + 0x188, lli);
    await q.w(DMAC + 0x180, 1);
    await q.step(1);
    expect(await q.r(DMAC + 0x30)).toBe(0);
    expect(twin.dram()).toEqual(new Map([[5, 2], [8, 1], [9, 1], [20, 1], [21, 1], [4095, 1]]));
    await q.step(500_000_000);
    expect(twin.dram()).toEqual(new Map([[5, 1]]));
  });

  test('a channel waits for the request of its device', async () => {
    const q = await Machine.start();
    const lli = DRAM + 0x30000;
    await q.write(lli, words(1 | ((46 | (1 << 8)) << 16), DRAM, DRAM + 0x1000, 16, 8, END));
    await q.w(DMAC + 0x108, lli);
    await q.w(DMAC + 0x100, 1);
    await q.step(1);
    expect(await q.r(DMAC + 0x30)).toBe(1);
    expect(await q.r(DMAC + 0x118)).toBe(16);
    await q.w(DMAC + 0x100, 0);
    expect(await q.r(DMAC + 0x30)).toBe(0);
  });
});

describe.skipIf(!available)('a UART', () => {
  test('sends at the speed of the line', async () => {
    const q = await Machine.start(['-serial', 'null']);
    await setBaud(q);
    await send(q, 'U'.repeat(256));
    expect(await q.r(UART3 + 0x80)).toBe(256);
    expect((await q.r(UART3 + 0x7c)) & 2).toBe(0);
    await q.step(128 * BYTE_NS);
    expect(await q.r(UART3 + 0x80)).toBe(128);
    await q.step(130 * BYTE_NS);
    expect((await q.r(UART3 + 0x14)) & 0x60).toBe(0x60);
  });

  test('a reset of the FIFO spares the byte on the line', async () => {
    const out = `${newDirectory()}/out`;
    const q = await Machine.start(['-serial', `file:${out}`]);
    await setBaud(q);
    await send(q, 'Cxy');
    await q.w(UART3 + 0x08, 0x05); // tcflush() right after write()
    await q.step(3 * BYTE_NS);
    expect((await q.r(UART3 + 0x14)) & 0x60).toBe(0x60);
    expect(readFileSync(out, 'latin1')).toBe('C');
  });

  test.each([['on', false], ['off', true]] as const)('line-rate=%s: bytes that nobody reads are kept: %p', async (paced, kept) => {
    const path = `${newDirectory()}/serial`;
    const q = await Machine.start(['-serial', `unix:${path},server=on,wait=off`, '-global', `t113-uart.line-rate=${paced}`]);
    const peer = await Connection.open(path, 10);
    try {
      peer.write(Buffer.from(Array.from({ length: 300 }, (_, i) => (i < 200 ? i : 0))));
      await until('a full FIFO', async () => (await q.r(UART3 + 0x84)) >= 256 && (paced === 'off' || ((await q.r(UART3 + 0x14)) & 2) !== 0), 10, 0.01);
      expect([await q.r(UART3), await q.r(UART3)]).toEqual([0, 1]);
      await q.w(UART3 + 0x08, 0x03); // the driver does this at open
      await Bun.sleep(200);
      expect((await q.r(UART3 + 0x84)) > 0).toBe(kept);
    } finally {
      peer.close();
    }
  });
});

describe.skipIf(!available)('a saved machine', () => {
  test('keeps the stage of the boot', async () => {
    const state = `${newDirectory()}/state`;
    const [q, before] = await Machine.withTwin(['-serial', 'null']);
    await setBaud(q);
    await send(q, 'U-Boot 20\n');
    await q.step(20_000_000);
    expect((await before.state()).boot_stage).toBe(Ad5mBootStage.AD5M_STAGE_UBOOT);
    await q.save(state);
    const [r, after] = await Machine.withTwin(['-serial', 'null', '-incoming', 'defer']);
    await r.load(state);
    await r.step(40_000_000); // the clock of qtest starts at 0 again
    expect(after.vtime()).toBeGreaterThan(20_000_000);
    expect((await after.state()).boot_stage).toBe(Ad5mBootStage.AD5M_STAGE_UBOOT);
  });

  test('keeps a finger on the screen, which can be lifted', async () => {
    const state = `${newDirectory()}/state`;
    const touched = async (m: Machine): Promise<number> => (await m.r(TPADC + 0x14)) & 3;
    const [q, before] = await Machine.withTwin(['-serial', 'null']);
    await q.w(TPADC + 0x04, 1 << 5); // MODE_EN
    await before.command('TOUCH', [100, 200, 1]);
    for (let i = 0; i < 8; i++) await q.step(20_000_000);
    expect(await touched(q)).toBe(1); // down, not up
    await q.save(state);
    const [r, after] = await Machine.withTwin(['-serial', 'null', '-incoming', 'defer']);
    await r.load(state);
    for (let i = 0; i < 20; i++) await r.step(20_000_000); // the clock of qtest starts at 0 again
    expect(await touched(r)).toBe(1);
    await after.command('TOUCH', [100, 200, 0]);
    for (let i = 0; i < 8; i++) await r.step(20_000_000);
    expect(await touched(r)).toBe(3);
  });
});

// Without boards nothing sets the room, 0 degrees. Under qtest core 0 never
// halts, and core 1 is off until the guest starts it.
describe.skipIf(!available)('the heat of the chip', () => {
  const HEAT = ['-global', 't113-ths.heat=on'];
  const celsius = async (q: Machine): Promise<number> => ((await q.r(THS + 0xc0)) - 2800) * -0.067;
  /** Within 0.2 degrees. */
  const near = (got: number, want: number): void => expect(Math.abs(got - want)).toBeLessThanOrEqual(0.2);

  test.each([['off', [], 45, 45], ['on', HEAT, 19 + 8, 19 + (8 * 1392) / 1008]] as const)('follows clock and load: %s', async (_, args, slow, fast) => {
    const q = await Machine.start(args);
    for (const [n, want] of [[42, slow], [58, fast]] as const) {
      await q.w(CCU, 0xf8000000 | ((n - 1) << 8));
      await q.step(200e9);
      near(await celsius(q), want);
    }
  });

  // Without "heat", as up to v1.1.0, a save has no part for it.
  test.each([['with it, loaded with it', HEAT, HEAT, 27], ['without it, loaded with it', [], HEAT, 45], ['without it, loaded without it', [], [], 45]] as const)('saved %s', async (_, saved, loaded, want) => {
    const [q, state] = [await Machine.start(saved), `${newDirectory()}/state`];
    await q.step(200e9);
    await q.save(state);
    expect(readFileSync(state).includes('t113-regs/ths-heat')).toBe(saved === HEAT);
    const r = await Machine.start([...loaded, '-incoming', 'defer']);
    await r.load(state);
    near(await celsius(r), want);
  });
});
