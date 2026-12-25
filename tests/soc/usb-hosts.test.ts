// The EHCI and OHCI controllers of the T113 with the USB stick, and what they do
// with lists that no driver would write. AD5M_QEMU selects the binary.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { until } from '../lib/wait.ts';
import { available, closeAll, DRAM, Machine, newDirectory, words } from './machine.ts';

const EHCI = 0x04200010; // operational registers of USB1
const OHCI = 0x04200400;
/** An EHCI transfer descriptor that waits, with three tries. */
const ACTIVE = 0x80 | (3 << 10);
const MS = 1_000_000;

afterEach(closeAll);

/** Bytes to send, or how many to read. */
type Data = Uint8Array | number;
const sizeOf = (data: Data): number => (typeof data === 'number' ? data : data.length);
const hex = (text: string): Buffer => Buffer.from(text, 'hex');

function stickArgs(): string[] {
  const stick = `${newDirectory()}/stick`;
  writeFileSync(stick, new Uint8Array(1 << 20));
  return ['-global', `ad5m-usb-stick.image=${stick}`, '-global', 'ad5m-usb-stick.plugged=on'];
}

/** Gives the port to the EHCI and resets it, which enables it. */
async function enablePort(q: Machine): Promise<void> {
  await q.w(EHCI + 0x40, 1);
  await q.w(EHCI + 0x44, (1 << 12) | (1 << 8));
  await q.w(EHCI + 0x44, 1 << 12);
}

/** A queue head for an address-0 device, whose first descriptor is `td`. */
const queueHead = (at: number, size: number, endpoint: number, td: number, control = false): Buffer =>
  words(at | 2, (size << 16) | (1 << 15) | (control ? 1 << 14 : 0) | (2 << 12) | (endpoint << 8), 1 << 30, 0, td, 1, 0);

/** One transfer over the asynchronous list. Packets have pid 0 out, 1 in, 2 setup. Returns what came in. */
async function transfer(q: Machine, endpoint: number, ...parts: (readonly [pid: number, data: Data])[]): Promise<Buffer> {
  const [qh, td, buf] = [DRAM + 0x1000, DRAM + 0x2000, DRAM + 0x4000];
  for (const [i, [pid, data]] of parts.entries()) {
    if (typeof data !== 'number' && data.length) await q.write(buf + 0x1000 * i, data);
    const next = i === parts.length - 1 ? 1 : td + 0x40 * (i + 1);
    await q.write(td + 0x40 * i, words(next, 1, ACTIVE | (pid << 8) | (sizeOf(data) << 16) | (i % 2 << 31), buf + 0x1000 * i, 0, 0, 0, 0));
  }
  await q.write(qh, queueHead(qh, 64, endpoint, td, endpoint === 0));
  await q.w(EHCI + 0x18, qh);
  await q.w(EHCI, 1 | (1 << 5));
  const status = td + 0x40 * (parts.length - 1) + 8;
  for (let i = 0; i < 20; i++) {
    await q.step(MS);
    if (!((await q.r(status)) & 0x80)) break;
  }
  await q.w(EHCI, 0);
  await q.step(MS);
  expect((await q.r(status)) & 0xc0).toBe(0);
  const read = parts.findIndex(([, data]) => typeof data === 'number' && data > 0);
  return read < 0 ? Buffer.alloc(0) : q.read(buf + 0x1000 * read, sizeOf(parts[read]![1]));
}

/** A command block wrapper of the mass storage class. */
function wrapper(tag: number, length: number, command: Uint8Array): Buffer {
  const out = Buffer.alloc(31);
  words(0x43425355, tag, length).copy(out);
  out.set([0x80, 0, command.length], 12);
  out.set(command, 15);
  return out;
}
const TEST_UNIT_READY = new Uint8Array(6);
const SET_CONFIGURATION = hex('0009010000000000');
const MASS_STORAGE_RESET = hex('21ff000000000000');
const GET_DEVICE_DESCRIPTOR = hex('8006000100001200');

describe.skipIf(!available)('EHCI', () => {
  const NOWHERE = 0xf0000000;
  test.each([
    ['asynchronous list', 0x21, 0x18, NOWHERE, 0], ['frame list', 0x11, 0x14, NOWHERE, 0],
    ['periodic queue head', 0x11, 0x14, DRAM, NOWHERE | 2], ['periodic isochronous descriptor', 0x11, 0x14, DRAM, NOWHERE | 4],
  ] as const)('a list that it cannot read halts it, not the emulator: %s', async (_, command, reg, base, entry) => {
    const q = await Machine.start();
    await q.write(DRAM, words(...Array<number>(1024).fill(entry)));
    await q.w(EHCI + reg, base);
    await q.w(EHCI, command);
    for (let i = 0; i < 4; i++) await q.step(5 * MS);
    expect((await q.r(EHCI + 4)) & (1 << 4)).not.toBe(0); // system error
    expect((await q.r(EHCI)) & 1).toBe(0); // stopped
  });

  test.each([2, 3])('pid %d on a data endpoint does not end the emulator', async (pid) => {
    const q = await Machine.start(stickArgs());
    const [qh, td] = [DRAM + 0x1000, DRAM + 0x2000];
    await q.write(td, words(1, 1, ACTIVE | (pid << 8) | (8 << 16), DRAM));
    await q.write(qh, queueHead(qh, 512, 1, td));
    await enablePort(q);
    expect((await q.r(EHCI + 0x44)) & (1 << 2)).not.toBe(0);
    await q.w(EHCI + 0x18, qh);
    await q.w(EHCI, 1 | (1 << 5));
    for (let i = 0; i < 4; i++) await q.step(5 * MS);
    expect((await q.r(td + 8)) >>> 16).toBe(8); // nothing moved
  });

  // Linux sends it after a transport error, then the next command.
  test('the class reset of the stick drops the command', async () => {
    const q = await Machine.start(stickArgs());
    await enablePort(q);
    const control = (request: Buffer): Promise<Buffer> => transfer(q, 0, [2, request], [1, new Uint8Array()]);
    const command = (tag: number, length: number): Promise<Buffer> => transfer(q, 2, [0, wrapper(tag, length, TEST_UNIT_READY)]);
    await control(SET_CONFIGURATION);
    await command(1, 512); // announces data that this command does not have
    await control(MASS_STORAGE_RESET);
    await command(2, 0);
    expect((await transfer(q, 1, [1, 13])).subarray(0, 12)).toEqual(words(0x53425355, 2, 0));
  });

  test('its traffic in the DRAM: a descriptor into a buffer over a block border', async () => {
    const [q, twin] = await Machine.withTwin(stickArgs());
    const [qh, td] = [DRAM + 0x1000, DRAM + 0x2000];
    const [setup, data] = [DRAM + (6 << 15), DRAM + (9 << 15) - 8];
    await q.write(setup, GET_DEVICE_DESCRIPTOR);
    await q.write(td, words(td + 0x40, 1, ACTIVE | (2 << 8) | (8 << 16), setup));
    await q.write(td + 0x40, words(1, 1, ACTIVE | (1 << 8) | (18 << 16) | (1 << 31), data, DRAM + (9 << 15)));
    await q.write(qh, queueHead(qh, 64, 0, td, true));
    await enablePort(q);
    expect((await q.r(EHCI + 0x44)) & (1 << 2)).not.toBe(0);
    await q.w(EHCI + 0x18, qh);
    await q.w(EHCI, 1 | (1 << 5));
    for (let i = 0; i < 20; i++) await q.step(MS);
    expect((await q.r(td + 0x48)) & 0xff).toBe(0);
    expect([...(await q.read(data, 2))]).toEqual([18, 1]);
    expect(twin.dram()).toEqual(new Map([[6, 1], [8, 1], [9, 1]]));
  });

  test('a saved machine keeps a descriptor on its way', async () => {
    const [args, state] = [stickArgs(), `${newDirectory()}/state`];
    const q = await Machine.start(args);
    await enablePort(q);
    await transfer(q, 0, [2, GET_DEVICE_DESCRIPTOR]);
    await q.save(state);
    const r = await Machine.start([...args, '-incoming', 'defer']);
    await r.load(state);
    expect([...(await transfer(r, 0, [1, 18])).subarray(0, 2)]).toEqual([18, 1]);
  });
});

/** The OHCI with its port enabled and the bulk list switched on. */
class Bulk {
  private at = DRAM + 0x10000;
  constructor(private readonly q: Machine) {}

  static async on(q: Machine): Promise<Bulk> {
    await q.write(DRAM + 0x1000, new Uint8Array(256));
    await q.w(OHCI + 0x18, DRAM + 0x1000);
    await q.w(OHCI + 0x50, 1 << 16); // power
    await q.w(OHCI + 0x54, 1 << 4); // reset, which enables the port
    expect((await q.r(OHCI + 0x54)) & 2).toBe(2);
    await q.w(OHCI + 0x04, (2 << 6) | (1 << 5));
    return new Bulk(q);
  }

  /** One endpoint per list, all served at the same time. Packets have pid 0 setup, 1 out, 2 in. Returns where answers go: 0x200 bytes for each packet of a list, 0x1000 for each list. */
  async run(...lists: { endpoint: number; packets: (readonly [pid: number, data: Data])[] }[]): Promise<number> {
    const [q, base] = [this.q, (this.at += 0x10000)];
    const [ed, td, buf] = [(i: number) => base + 0x100 * i, (i: number, k: number) => base + 0x1000 * (i + 1) + 0x20 * k, (i: number, k: number) => base + 0x8000 + 0x1000 * i + 0x200 * k];
    for (const [i, { endpoint, packets }] of lists.entries()) {
      for (const [k, [pid, data]] of packets.entries()) {
        const size = sizeOf(data);
        if (typeof data !== 'number' && size) await q.write(buf(i, k), data);
        await q.write(td(i, k), words((0xf << 28) | (1 << 18) | (pid << 19), size && buf(i, k), td(i, k + 1), size && buf(i, k) + size - 1));
      }
      await q.write(ed(i), words((64 << 16) | (endpoint << 7), td(i, packets.length), td(i, 0), i + 1 < lists.length ? ed(i + 1) : 0));
    }
    await q.w(OHCI + 0x28, base);
    await q.w(OHCI + 0x08, 1 << 2);
    // The stick reads its image in the time of this computer.
    await until('end of the bulk lists', async () => {
      await q.step(MS);
      for (const [i, { packets }] of lists.entries()) if (((await q.r(ed(i) + 8)) & ~0xf) !== td(i, packets.length)) return false;
      return true;
    }, 10, 0.001);
    for (const [i, { packets }] of lists.entries()) for (const k of packets.keys()) expect((await q.r(td(i, k))) >>> 28).toBe(0);
    return buf(0, 0);
  }
}

describe.skipIf(!available)('OHCI', () => {
  test('an isochronous endpoint without a direction', async () => {
    const q = await Machine.start(stickArgs());
    const [hcca, ed, td] = [DRAM + 0x1000, DRAM + 0x2000, DRAM + 0x3000];
    await q.write(hcca, words(...Array<number>(32).fill(ed)));
    await q.write(ed, words((64 << 16) | (1 << 15) | (1 << 7), 0, td, 0));
    const offsets = [0, 2, 4, 6].map((i) => (0xe000 + 8 * i) | ((0xe000 + 8 * (i + 1)) << 16));
    await q.write(td, words(7 << 24, DRAM + 0x4000, 0, DRAM + 0x4fff, ...offsets));
    await q.w(OHCI + 0x18, hcca);
    await q.w(OHCI + 0x50, 1 << 16); // power
    await q.w(OHCI + 0x54, 1 << 4); // reset, which enables the port
    expect((await q.r(OHCI + 0x54)) & 2).toBe(2);
    await q.w(OHCI + 0x04, (2 << 6) | (1 << 3) | (1 << 2));
    for (let i = 0; i < 4; i++) await q.step(MS);
    expect((await q.r(OHCI + 0x3c)) & 0xffff).toBeGreaterThan(1);
    expect(await q.r(ed + 8)).toBe(td); // still in the list
  });

  const STATUS = [2, 13] as const;
  const command = (tag: number, length: number, block: Uint8Array) => ({ endpoint: 2, packets: [[1, wrapper(tag, length, block)] as const] });
  const RESET = { endpoint: 0, packets: [[0, MASS_STORAGE_RESET], [2, 0]] as const };
  // OHCI serves its lists while a packet completes. What comes then must not
  // meet the request that has just ended.
  test.each(['status and command', 'class reset'])('goes on while a command ends: %s', async (name) => {
    const q = await Machine.start(stickArgs());
    const bulk = await Bulk.on(q);
    const reset = name === 'class reset';
    await bulk.run({ endpoint: 0, packets: [[0, SET_CONFIGURATION], [2, 0]] });
    await bulk.run(command(1, 0, TEST_UNIT_READY)); // clears UNIT ATTENTION
    await bulk.run({ endpoint: 1, packets: [STATUS] });
    // Announces more than the block that it reads, so that the data packet ends with the command.
    await bulk.run(
      command(1, 1024, hex('28000000000000000100')), { endpoint: 1, packets: reset ? [[2, 1024]] : [[2, 1024], STATUS] },
      reset ? { ...RESET, packets: [...RESET.packets] } : command(2, 0, TEST_UNIT_READY),
    );
    if (reset) await bulk.run(command(2, 0, TEST_UNIT_READY));
    const at = await bulk.run({ endpoint: 1, packets: [STATUS] });
    expect(await q.read(at, 8)).toEqual(words(0x53425355, 2));
  });

  test('a saved machine keeps it', async () => {
    const [args, state] = [stickArgs(), `${newDirectory()}/state`];
    const q = await Machine.start(args);
    await Bulk.on(q);
    await q.save(state);
    const r = await Machine.start([...args, '-incoming', 'defer']);
    await r.load(state);
    expect(await r.r(OHCI + 0x04)).toBe((2 << 6) | (1 << 5));
    expect(await r.r(OHCI + 0x18)).toBe(DRAM + 0x1000);
    expect((await r.r(OHCI + 0x54)) & 2).toBe(2);
    for (let i = 0; i < 20; i++) await r.step(MS);
    expect((await r.r(OHCI + 0x3c)) & 0xffff).toBeGreaterThan(1); // frames go on
    const at = await new Bulk(r).run({ endpoint: 0, packets: [[0, GET_DEVICE_DESCRIPTOR], [2, 18], [1, 0]] });
    expect([...(await r.read(at + 0x200, 2))]).toEqual([18, 1]);
  });
});
