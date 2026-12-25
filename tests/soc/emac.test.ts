// Registers, descriptors and PHY of the Ethernet port. qtest drives the
// registers; no guest runs. AD5M_QEMU selects the binary. AD5M_FUZZ_SEEDS is the
// number of random runs (default 4) and AD5M_FUZZ_FIRST the first seed (1).
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { crc32 } from 'node:zlib';
import { Random } from '../lib/random.ts';
import { Twin } from '../lib/twin.ts';
import { now } from '../lib/wait.ts';
import {
  BUFS, CHECKSUM, CTL1, descriptor, DMA_ON, EMAC, EN, ENABLE, FILTER, FIRST, HASH0, HASH1, INT, INT_RX, INT_RX_UA, INT_TX, INT_TX_UA, LAST, MAC, mdio,
  MII_CMD, MII_DATA, OWN, type Port, port as open, receiveOn, RESET_CTL1, RING, RX0, RX1, RX_CUR, RX_ERROR, RX_FIRST, RX_LAST, RX_LIST, RX_NO_BUF, set, STA,
  START, transmitOn, TX0, TX1, TX_CUR, TX_LIST,
} from './emac.ts';
import { available, closeAll, DRAM, Machine, newDirectory, words } from './machine.ts';

const PEER = Buffer.from('02ad5e0000fe', 'hex');
const EVERYONE = Buffer.alloc(6, 0xff);
/** Interrupt 78 of the GIC, SPI 46, is pending. */
const pending = async (q: Machine): Promise<boolean> => ((await q.r(0x03021000 + 0x208)) & (1 << 14)) !== 0;

const frame = (size: number, to: Uint8Array = MAC): Buffer =>
  Buffer.concat([to, PEER, Buffer.from([0x88, 0xb5]), Buffer.from(Array.from({ length: size }, (_, i) => i & 0xff))]).subarray(0, size);
const padded = (data: Uint8Array): Buffer => Buffer.concat([data, Buffer.alloc(60)]).subarray(0, 60);

let ports: Port[] = [];
async function port(...args: string[]): Promise<Port> {
  const p = await open(...args);
  ports.push(p);
  return p;
}
afterEach(async () => {
  for (const { wire } of ports) wire.close();
  ports = [];
  await closeAll();
});

describe.skipIf(!available)('the Ethernet port', () => {
  test('reset values, and a reset by software', async () => {
    const { q } = await port();
    expect(await q.r(CTL1)).toBe(RESET_CTL1);
    expect(await q.r(EMAC + 0x54)).toBe(0xffffffff);
    for (const reg of [FILTER, HASH0, TX0, EN]) await q.w(reg, 0x10);
    await q.w(CTL1, 1);
    expect(await q.r(CTL1)).toBe(RESET_CTL1);
    for (const reg of [FILTER, HASH0, TX0, EN]) expect(await q.r(reg)).toBe(0);
  });

  test('one PHY on the MDIO bus, with a link', async () => {
    const { q } = await port();
    const ids: number[] = [];
    for (let phy = 0; phy < 32; phy++) ids.push(await mdio(q, phy, 2));
    expect([...ids.keys()].filter((phy) => ids[phy] !== 0xffff)).toEqual([1]);
    expect(ids[1]).not.toBe(0);
    expect((await mdio(q, 1, 1)) & 0x24).toBe(0x24);
    expect((await mdio(q, 1, 5)) & 0x1e0).toBe(0x1e0);
    await mdio(q, 1, 0, 1 << 11); // power down
    expect((await mdio(q, 1, 1)) & 0x24).toBe(0);
    await mdio(q, 1, 0, 1 << 15);
    expect(await mdio(q, 1, 0)).toBe(0x3100);
    expect((await mdio(q, 1, 1)) & 4).toBe(4);
  });

  // The second machine has the network that QEMU makes on its own.
  test.each([['no network', ['-nic', 'none']], ['a network that does not name the port', []]] as const)('no link with %s', async (_, nic) => {
    const q = await Machine.start([], { nic });
    await q.w(MII_CMD, (1 << 12) | (2 << 4) | 1);
    expect([0, 0xffff]).not.toContain(await q.r(MII_DATA));
    await q.w(MII_CMD, (1 << 12) | (1 << 4) | 1);
    expect((await q.r(MII_DATA)) & 0x24).toBe(0);
  });

  test('a frame in two parts, and its interrupt', async () => {
    const { q, wire } = await port();
    const data = frame(300);
    await q.write(BUFS, data);
    await descriptor(q, 0, OWN, FIRST | 100, BUFS, RING + 16);
    await descriptor(q, 1, OWN, LAST | INT | 200, BUFS + 100, RING + 32);
    await q.w(EN, INT_TX);
    await transmitOn(q);
    expect(await wire.receive()).toEqual(data);
    expect([await q.r(RING), await q.r(RING + 16)]).toEqual([0, 0]);
    expect(await q.r(STA)).toBe(INT_TX | INT_TX_UA);
    expect(await q.r(TX_CUR)).toBe(RING + 32);
    expect(await pending(q)).toBe(true);
    await q.w(STA, INT_TX | INT_TX_UA);
    expect(await q.r(STA)).toBe(0);
    expect(await pending(q)).toBe(false);
  });

  test('it waits for the rest of a frame', async () => {
    const { q, wire } = await port();
    const data = frame(300);
    await q.write(BUFS, data);
    await descriptor(q, 0, OWN, FIRST | 100, BUFS, RING + 16);
    await descriptor(q, 1, 0, 0, 0, 0);
    await transmitOn(q);
    await descriptor(q, 1, OWN, LAST | 200, BUFS + 100, RING + 32);
    await q.w(TX1, DMA_ON | START);
    expect(await wire.receive()).toEqual(data);
  });

  test('it fills up short frames', async () => {
    const { q, wire } = await port();
    await q.write(BUFS, frame(20));
    for (const [i, size] of [0, 20].entries()) await descriptor(q, i, OWN, FIRST | LAST | size, BUFS, RING + 16 * (i + 1));
    await transmitOn(q);
    expect(await wire.receive()).toEqual(Buffer.alloc(60));
    expect(await wire.receive()).toEqual(padded(frame(20)));
  });

  test('it fills in the checksums of IP and UDP', async () => {
    const { q, wire } = await port();
    const [ip, udp] = [Buffer.from('4500002000010000401100000a00020f0a000202', 'hex'), Buffer.from('04d20035000c0000', 'hex')];
    await q.write(BUFS, Buffer.concat([PEER, MAC, Buffer.from([8, 0]), ip, udp, Buffer.from('ping')]));
    await descriptor(q, 0, OWN, FIRST | LAST | CHECKSUM | 46, BUFS, RING + 16);
    await transmitOn(q);
    const sent = await wire.receive();
    /** RFC 1071: 0xffff when the checksum is right. */
    const total = (data: Buffer): number => {
      let sum = 0;
      for (let i = 0; i < data.length; i += 2) sum += data.readUInt16BE(i);
      while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
      return sum;
    };
    expect(total(sent.subarray(14, 34))).toBe(0xffff);
    const pseudo = Buffer.concat([sent.subarray(26, 34), Buffer.from([0, 17, 0, 12])]);
    expect(total(Buffer.concat([pseudo, sent.subarray(34, 46)]))).toBe(0xffff);
  });

  test('it refuses bad descriptors and goes on', async () => {
    const { q, wire } = await port();
    const good = frame(60);
    await q.write(BUFS, good);
    // Too long in three parts, then a buffer in device memory.
    for (const [i, flags] of [FIRST, 0, LAST].entries()) await descriptor(q, i, OWN, flags | 2047, BUFS, RING + 16 * (i + 1));
    await descriptor(q, 3, OWN, FIRST | LAST | 64, EMAC, RING + 64);
    await descriptor(q, 4, OWN, FIRST | LAST | 60, BUFS, RING + 80);
    await transmitOn(q);
    expect(await wire.receive()).toEqual(good);
    expect([await q.r(RING + 32), await q.r(RING + 48), await q.r(RING + 64)]).toEqual([RX_ERROR | RX_NO_BUF, RX_ERROR | RX_NO_BUF, 0]);
  });

  test('chains without an end: a cycle beside the start, and descriptors that nobody can close', async () => {
    const { q, wire } = await port();
    await descriptor(q, 0, 0, 0, 0, RING + 16);
    await descriptor(q, 1, 0, 0, 0, RING + 16);
    await q.w(RX_LIST, RING);
    await q.w(RX1, DMA_ON);
    await q.w(RX0, ENABLE);
    wire.send(frame(60, EVERYONE));
    await set(q, STA, INT_RX_UA);
    for (const start of [0, EMAC, 0xfffffff0, 0x06000000]) {
      await q.w(TX_LIST, start);
      await q.w(TX0, ENABLE);
      await q.w(TX1, DMA_ON | START);
      await q.r(TX_CUR);
    }
    // Of length 0, owned, and pointing to itself.
    await descriptor(q, 0, OWN, 0, BUFS, RING);
    await q.w(TX_LIST, RING);
    await q.w(TX1, DMA_ON | START);
    expect(await q.r(RING)).toBe(0);
  });

  test('it receives, and fills up a short frame', async () => {
    const { q, wire } = await port();
    await q.w(EN, INT_RX);
    await receiveOn(q, [2047, 2047]);
    const data = frame(300);
    wire.send(data);
    await set(q, STA, INT_RX);
    expect(await pending(q)).toBe(true);
    expect(await q.r(RING)).toBe((304 << 16) | RX_FIRST | RX_LAST);
    expect(await q.read(BUFS, 304)).toEqual(Buffer.concat([data, words(crc32(data))]));
    expect(await q.r(RX_CUR)).toBe(RING + 16);
    await q.w(STA, INT_RX);
    expect(await pending(q)).toBe(false);
    wire.send(frame(20));
    await set(q, STA, INT_RX);
    expect(await q.r(RING + 16)).toBe((64 << 16) | RX_FIRST | RX_LAST);
    expect(await q.read(BUFS + 0x1000, 60)).toEqual(padded(frame(20)));
  });

  const [RING_BLOCK, BUFS_BLOCK] = [(RING - DRAM) >> 15, (BUFS - DRAM) >> 15];
  test('its traffic in the DRAM: sending', async () => {
    const twin = `${newDirectory()}/twin`;
    const { q, wire } = await port('-M', `twin=${twin}`);
    await descriptor(q, 0, OWN, FIRST | 100, BUFS, RING + 16);
    await descriptor(q, 1, OWN, LAST | 200, BUFS + 0x7f80, 0);
    await transmitOn(q);
    await wire.receive();
    // The third descriptor, at address 0 below the DRAM, is no traffic.
    expect((await Twin.open(twin)).dram()).toEqual(new Map([[RING_BLOCK, 2], [BUFS_BLOCK, 2], [BUFS_BLOCK + 1, 1]]));
  });

  test('its traffic in the DRAM: receiving', async () => {
    const twin = `${newDirectory()}/twin`;
    const { q, wire } = await port('-M', `twin=${twin}`);
    await receiveOn(q, [2047, 2047]);
    wire.send(frame(300));
    await set(q, STA, INT_RX);
    expect((await Twin.open(twin)).dram()).toEqual(new Map([[RING_BLOCK, 1], [BUFS_BLOCK, 1]]));
  });

  test('it receives in parts, and cuts what does not fit', async () => {
    const { q, wire } = await port();
    await receiveOn(q, [128, 128, 128]);
    const data = frame(196);
    wire.send(data);
    await set(q, STA, INT_RX);
    expect(await q.r(RING)).toBe(RX_FIRST);
    expect(await q.r(RING + 16)).toBe((200 << 16) | RX_LAST);
    expect(data).toEqual(Buffer.concat([await q.read(BUFS, 128), await q.read(BUFS + 0x1000, 68)]));
    await q.w(STA, INT_RX);
    wire.send(data); // one descriptor left
    await set(q, STA, INT_RX);
    expect(await q.r(RING + 32)).toBe((128 << 16) | RX_FIRST | RX_LAST | RX_NO_BUF | RX_ERROR);
  });

  test('it keeps frames until there is room', async () => {
    const { q, wire } = await port();
    await receiveOn(q, [2047]);
    const sizes = [60, 61, 62];
    for (const size of sizes) wire.send(frame(size));
    for (const size of sizes) {
      await set(q, STA, INT_RX);
      if (size < 62) await set(q, STA, INT_RX_UA);
      expect((await q.r(RING)) >>> 16).toBe(size + 4);
      await q.w(STA, INT_RX | INT_RX_UA);
      await descriptor(q, 0, OWN);
      await q.w(EN, INT_RX);
    }
  });

  test('its filter', async () => {
    const { q, wire } = await port();
    await receiveOn(q, Array<number>(16).fill(2047));
    const [group, other] = [Buffer.from('01005e0000fb', 'hex'), Buffer.from('02ad5e0000aa', 'hex')];
    /** How many of these addresses it takes a frame for. */
    const taken = async (...to: Uint8Array[]): Promise<number[]> => {
      const out: number[] = [];
      for (const address of to) {
        const before = await q.r(RX_CUR);
        wire.send(frame(60, address));
        const filter = await q.r(FILTER);
        await Bun.sleep(50);
        await q.w(FILTER, filter);
        out.push(((((await q.r(RX_CUR)) - before) / 16) + 16) % 16);
      }
      return out;
    };
    expect(await taken(MAC, other, group, EVERYONE)).toEqual([1, 0, 0, 1]);
    await q.w(FILTER, (1 << 16) | (1 << 17));
    expect(await taken(group, EVERYONE)).toEqual([1, 0]);
    await q.w(FILTER, 1 << 9);
    expect(await taken(group)).toEqual([0]);
    // bitrev32(crc32_le(~0, addr)) >> 26, as the driver computes it
    const bit = parseInt((crc32(group) >>> 0).toString(2).padStart(32, '0').split('').reverse().join(''), 2) >>> 26;
    await q.w(bit & 32 ? HASH0 : HASH1, 1 << (bit & 31));
    expect(await taken(group)).toEqual([1]);
    await q.w(FILTER, 1 << 31);
    expect(await taken(other)).toEqual([1]);
  });

  test('a saved machine keeps half a frame', async () => {
    const state = `${newDirectory()}/state`;
    const { q } = await port();
    await q.write(BUFS, frame(300));
    await descriptor(q, 0, OWN, FIRST | 100, BUFS, RING + 16);
    await transmitOn(q); // half a frame is inside the controller now
    await q.w(FILTER, 1 << 16);
    await mdio(q, 1, 4, 0x61);
    await q.save(state);
    const { q: r, wire } = await port('-incoming', 'defer');
    await r.load(state);
    expect(await r.r(FILTER)).toBe(1 << 16);
    expect(await mdio(r, 1, 4)).toBe(0x61);
    await descriptor(r, 1, OWN, LAST | 200, BUFS + 100, RING + 32);
    await r.w(TX1, DMA_ON | START);
    // QEMU announces the machine with RARP frames first.
    let got: Buffer = await wire.receive();
    while (got.readUInt16BE(12) === 0x8035) got = await wire.receive();
    expect(got).toEqual(frame(300));
  });
});

describe.skipIf(!available)('random registers, descriptors and frames: every step ends', () => {
  const STEPS = 40_000;
  const STEP_LIMIT_S = 5;
  const LIMIT_S = 180;
  const FIRST_SEED = Number(process.env.AD5M_FUZZ_FIRST ?? 1);
  const seeds = Array.from({ length: Number(process.env.AD5M_FUZZ_SEEDS ?? 4) }, (_, i) => FIRST_SEED + i);

  test.each(seeds)('seed %d', async (seed) => {
    const random = new Random(seed);
    const { q, wire } = await port();
    const spots = Array.from({ length: 8 }, (_, i) => RING + 16 * i);
    const odd = [0, 3, EMAC, EMAC + 0x14, 0x06000000, 0x47fffff8, 0xfffffffc];
    const place = (): number => (random.random() < 0.9 ? random.choice(spots) : random.choice([...odd, random.getrandbits(32)]));
    let [sent, closed, worst] = [0, 0, 0];
    const count = (async () => {
      for (;;) {
        await wire.receive(LIMIT_S);
        sent++;
      }
    })().catch(() => {});
    for (let i = 0; i < STEPS; i++) {
      const begin = now();
      const kind = random.random();
      if (kind < 0.35) {
        const status = random.random() < 0.8 ? OWN : random.getrandbits(32);
        let ctl = random.getrandbits(32);
        if (random.random() < 0.6) ctl &= ~0x7ff | random.choice([0, 0x3f, 0x1ff]);
        if (random.random() < 0.5) ctl |= FIRST | LAST;
        const buffer = random.random() < 0.3 ? place() : BUFS;
        await q.write(random.choice(spots), words(status, ctl, buffer, place()));
      } else if (kind < 0.55) {
        await q.w(random.choice([TX1, RX1]), DMA_ON | START);
        await q.w(random.choice([TX0, RX0]), ENABLE);
      } else if (kind < 0.65) {
        await q.w(random.choice([TX_LIST, RX_LIST]), place());
        await q.w(FILTER, 1 << 31);
      } else if (kind < 0.7) {
        await q.w(FILTER, 1 << 31);
      } else if (kind < 0.85) {
        const data = random.randbytes(random.choice([1, 5, 60, 1514, 2044, 2045, 9000]));
        if (!wire.waiting) wire.send(data);
      } else if (kind < 0.93) {
        await q.w(EMAC + 4 * random.randrange(0x110 / 4), random.getrandbits(32));
      } else {
        if ((await q.r(random.choice(spots))) & RX_LAST) closed++;
        await q.r(EMAC + 4 * random.randrange(0x10000 / 4));
      }
      worst = Math.max(worst, now() - begin);
    }
    await q.w(CTL1, 1);
    expect(await q.r(CTL1)).toBe(RESET_CTL1);
    expect(q.qemu.exitCode).toBeNull();
    expect(Math.min(sent, closed)).toBeGreaterThan(50); // else the DMA did not run
    expect(worst).toBeLessThan(STEP_LIMIT_S);
    wire.close();
    await count;
  }, LIMIT_S * 1000);
});
