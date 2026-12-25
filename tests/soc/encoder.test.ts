// Register-level checks of the JPEG encoder in the T113 video engine. No guest
// and no vendor files: the test writes the file header through the put-bits port
// as the vendor library does, and decodes the result. AD5M_QEMU selects the
// binary.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { Random } from '../lib/random.ts';
import { now, until } from '../lib/wait.ts';
import { available, closeAll, DRAM, Machine, newDirectory } from './machine.ts';
import { excess, nv12, picture, xbgr, xrgb } from './pictures.ts';

const [VE, IOMMU, DE] = [0x01c0e000, 0x02010000, 0x05000000];
const [DONE, FULL, MB_OVERTIME, OVERTIME] = [1, 2, 4, 8];
const PUT_READY = 1 << 9;
const IDLE = 7 << 9;
const ENCODE_NS = 2_000_000;
const VERSION = 0x16670040;
const [SRC, OUT, TABLES] = [DRAM + 0x01000000, DRAM + 0x02000000, DRAM + 0x03000000];
const [XRGB, NV12] = [0x80000000, 0];

afterEach(closeAll);

const hex = (...text: string[]): Buffer => Buffer.from(text.join(''), 'hex');
// ITU-T T.81: figure A.6, tables K.1 and K.2 in raster order, K.3 to K.6.
const diagonal = (i: number): number => (i >> 3) + (i % 8);
const ZIGZAG = Array.from({ length: 64 }, (_, i) => i).sort((a, b) => diagonal(a) - diagonal(b) || (diagonal(a) % 2 ? a - b : b - a));
const LUMA = hex(
  '100b0a101828333d', '0c0c0e131a3a3c37', '0e0d101828394538', '0e11161d3357503e',
  '12162538446d674d', '182337405168715c', '31404e5767797865', '485c5f6270646763',
);
const CHROMA = hex('1112182f63636363', '12151a4263636363', '181a386363636363', '2f42636363636363', '63'.repeat(32));
const DC_VALUES = '000102030405060708090a0b';
const DC_LUMA = hex('00010501010101010100000000000000', DC_VALUES);
const DC_CHROMA = hex('00030101010101010101010000000000', DC_VALUES);
const AC_LUMA = hex(
  '0002010303020403050504040000017d',
  '01020300041105122131410613516107227114328191a1082342b1c11552d1f0',
  '2433627282090a161718191a25262728292a3435363738393a43444546474849',
  '4a535455565758595a636465666768696a737475767778797a83848586878889',
  '8a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5',
  'c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8', 'f9fa',
);
const AC_CHROMA = hex(
  '00020102040403040705040400010277',
  '000102031104052131061241510761711322328108144291a1b1c109233352f0',
  '156272d10a162434e125f11718191a262728292a35363738393a434445464748',
  '494a535455565758595a636465666768696a737475767778797a828384858687',
  '88898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3',
  'c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8', 'f9fa',
);

/** As libjpeg scales the tables of the standard. */
function quant(base: Uint8Array, quality: number): number[] {
  const scale = quality >= 50 ? 200 - 2 * quality : Math.floor(5000 / quality);
  return [...base].map((q) => Math.min(Math.max(Math.floor((q * scale + 50) / 100), 1), 255));
}

function header(width: number, height: number, tables: readonly (readonly number[])[]): Buffer {
  const segment = (marker: number, ...body: number[]): number[] => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
  return Buffer.from([
    0xff, 0xd8,
    ...tables.flatMap((table, i) => segment(0xdb, i, ...ZIGZAG.map((z) => table[z]!))),
    ...segment(0xc0, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, ...hex('012200021101031101')),
    ...[[0, DC_LUMA], [0x10, AC_LUMA], [1, DC_CHROMA], [0x11, AC_CHROMA]].flatMap(([index, codes]) => segment(0xc4, index as number, ...(codes as Buffer))),
    ...segment(0xda, ...hex('03010002110311003f00')),
  ]);
}

interface Job { luma?: number; out?: number; room?: number; quality?: number; head?: boolean; format?: number }

/** The register writes of the vendor library for one picture. */
async function prepare(q: Machine, width: number, height: number, { luma = SRC, out = OUT, room = 0x5e000, quality = 90, head = true, format = XRGB }: Job = {}): Promise<void> {
  const [across, down] = [width >> 4, height >> 4];
  const tables = [quant(LUMA, quality), quant(CHROMA, quality)] as const;
  for (const [offset, value] of [
    [0x000, 0x000200c0], [0xb18, 0x00010000], [0xa00, (across << 16) | down], [0xa04, across << 16], [0xa14, across], [0xa2c, (down << 16) | across],
    [0xa08, format], [0xa78, luma], [0xa7c, luma + width * height], [0xb14, 0xf], [0xb1c, 0x207], [0xb88, 0], [0xb80, out], [0xb84, out + room - 1],
    [0xb8c, room * 8], [0xb04, 0x80000000],
  ] as const) await q.w(VE + offset, value);
  if (head) {
    for (const byte of header(width, height, tables)) {
      await q.w(VE + 0xb20, byte);
      await q.w(VE + 0xb18, 0x00010801);
    }
  }
  await q.w(VE + 0xb04, 0xc0000000 | (Math.floor(1024 / tables[1][0]!) << 16) | Math.floor(1024 / tables[0][0]!));
  await q.w(VE + 0xbe0, 0);
  for (const value of tables.flat()) await q.w(VE + 0xbe4, ((value >> 1) << 16) | Math.min(Math.floor(65536 / value) + 1, 65535));
}

/** Interrupt 98 of the GIC, SPI 66, is pending. */
const interrupt = async (q: Machine): Promise<boolean> => ((await q.r(0x03021200 + 4 * (98 >> 5))) & (1 << 98 % 32)) !== 0;
const idle = async (q: Machine): Promise<number> => (await q.r(VE + 4)) & IDLE;

/** Starts, checks the time it takes, and returns the status. */
async function encode(q: Machine): Promise<number> {
  await q.w(VE + 0xb18, 0x00010008);
  expect(await q.r(VE + 0xb1c)).toBe(PUT_READY);
  expect(await idle(q)).toBe(0);
  expect(await interrupt(q)).toBe(false);
  await q.step(ENCODE_NS);
  expect(await idle(q)).toBe(IDLE);
  expect(await interrupt(q)).toBe(true);
  const status = (await q.r(VE + 0xb1c)) & ~PUT_READY;
  await q.w(VE + 0xb14, (await q.r(VE + 0xb14)) & ~7); // the driver's acknowledge
  expect(await interrupt(q)).toBe(false);
  await q.w(VE + 0xb1c, status);
  expect(await q.r(VE + 0xb1c)).toBe(PUT_READY);
  return status;
}

async function jpeg(q: Machine): Promise<Buffer> {
  const bits = await q.r(VE + 0xb90);
  expect(bits % 8).toBe(0);
  return Buffer.concat([await q.read(OUT, bits / 8), hex('ffd9')]);
}

/** Within the limit in Y, Cb and Cr. */
const within = (over: number[]): void => expect(over.filter((e) => e > 0)).toEqual([]);

describe.skipIf(!available)('the JPEG encoder', () => {
  test('its version is that of the real chip', async () => {
    const q = await Machine.start();
    await q.w(VE + 0xf0, 0);
    expect([await q.r(VE + 0xf0), await q.r(VE + 0xe0), await q.r(VE + 0xe4)]).toEqual([VERSION, 0x13010, 0x10210]);
  });

  test.each([['xrgb', XRGB, xrgb], ['nv12', NV12, nv12]] as const)('pictures from %s are as good as those of libjpeg', async (_, format, convert) => {
    const q = await Machine.start();
    for (const [width, height, quality] of [[800, 480, 90], [80, 64, 50], [64, 80, 100], [16, 16, 10]] as const) {
      const image = picture(width, height);
      await q.write(SRC, convert(image));
      await prepare(q, width, height, { quality, format });
      expect(await encode(q)).toBe(DONE);
      within(await excess(await jpeg(q), image, quality));
    }
  });

  test('wrong colours are noticed', async () => {
    const q = await Machine.start();
    const image = picture(80, 64);
    await q.write(SRC, xbgr(image));
    await prepare(q, 80, 64);
    expect(await encode(q)).toBe(DONE);
    const [y, ...chroma] = await excess(await jpeg(q), image, 90);
    expect(y).toBeGreaterThan(0);
    for (const c of chroma) expect(c).toBeGreaterThan(0);
  });

  // The comparison above can fail.
  test('a wrong table is noticed', async () => {
    const q = await Machine.start();
    const image = picture(80, 64);
    await q.write(SRC, xrgb(image));
    await prepare(q, 80, 64);
    await q.w(VE + 0xbe0, 0);
    for (let i = 0; i < 3; i++) await q.w(VE + 0xbe4, (1 << 16) | Math.floor(65536 / 9));
    expect(await encode(q)).toBe(DONE);
    expect((await excess(await jpeg(q), image, 90))[0]).toBeGreaterThan(0);
  });

  test('two runs give the same bytes', async () => {
    const runs: Buffer[] = [];
    for (let i = 0; i < 2; i++) {
      const q = await Machine.start();
      await q.write(SRC, xrgb(picture(320, 240, 7)));
      await prepare(q, 320, 240);
      expect(await encode(q)).toBe(DONE);
      runs.push(await jpeg(q));
    }
    expect(runs[0]!.equals(runs[1]!)).toBe(true);
  });

  test('it stops at the end of its output', async () => {
    const q = await Machine.start();
    await q.write(SRC, xrgb(picture(320, 240)));
    for (const room of [3000, 5000, 9000]) {
      await q.write(OUT, Buffer.alloc(0x10000, 0xa5));
      await prepare(q, 320, 240, { room });
      expect(await encode(q)).toBe(FULL);
      expect((await q.read(OUT + room, 0x10000 - room)).every((byte) => byte === 0xa5)).toBe(true);
    }
    // Too small for any picture of this size: nothing is written.
    await q.write(OUT, Buffer.alloc(0x1000, 0xa5));
    await prepare(q, 320, 240, { room: 1199, head: false });
    expect(await encode(q)).toBe(FULL);
    expect((await q.read(OUT, 0x1000)).every((byte) => byte === 0xa5)).toBe(true);
    // An end below the start leaves no room, for a header byte either.
    await q.w(VE + 0xb84, OUT - 1);
    await q.w(VE + 0xb18, 0x00010801);
    expect(await q.r(VE + 0xb1c)).toBe(PUT_READY | FULL);
  });

  test('sizes at the limits, and beyond', async () => {
    const q = await Machine.start();
    await prepare(q, 4096, 4096, { room: 0x200000, head: false });
    expect(await encode(q)).toBe(DONE);
    for (const [format, offset, value] of [
      [XRGB, 0xa00, 0x01010001], [XRGB, 0xa00, 0x00010101], [XRGB, 0xa00, 0], [XRGB, 0xa00, 0xffffffff], [XRGB, 0xa08, 0x90000000],
      [XRGB, 0xa2c, 0x00040005], [XRGB, 0xa04, 0], [XRGB, 0xa78, 0xffffe000], [XRGB, 0xa08, 1],
      [NV12, 0xa14, 0], [NV12, 0xa78, 0xfffff800], [NV12, 0xa7c, 0xfffffc00],
    ] as const) {
      await prepare(q, 64, 64, { head: false, format });
      await q.w(VE + offset, value);
      if (offset === 0xa00) {
        await q.w(VE + 0xa2c, ((value & 0x7ff) << 16) | (value >>> 16));
        await q.w(VE + 0xa04, 0x3ff0000);
        await q.w(VE + 0xa14, 0xfff);
      }
      expect([offset, value, await encode(q)]).toEqual([offset, value, OVERTIME]);
    }
  });

  test('it starts only when it is switched on', async () => {
    const q = await Machine.start();
    await prepare(q, 64, 64, { head: false });
    await q.w(VE, 0);
    await q.w(VE + 0xb18, 0x00010008);
    await q.step(2 * ENCODE_NS);
    expect(await q.r(VE + 0xb1c)).toBe(PUT_READY);
  });

  test('it works through the IOMMU, and stops at a page that is not mapped', async () => {
    const q = await Machine.start();
    const [width, height, room] = [80, 64, 0x3000];
    const image = picture(width, height);
    const source = xrgb(image);
    // Address 0: the picture, its pages in reverse. Address 1 MiB: the output.
    const pages = Math.ceil(source.length / 4096);
    for (let i = 0; i < pages; i++) {
      const page = SRC + (pages - 1 - i) * 4096;
      await q.write(page, source.subarray(i * 4096, (i + 1) * 4096));
      await q.w(TABLES + 0x4000 + i * 4, page | 0xe);
    }
    for (let i = 0; i < room / 4096; i++) await q.w(TABLES + 0x4400 + i * 4, (OUT + i * 4096) | 0xe);
    await q.w(TABLES, (TABLES + 0x4000) | 1);
    await q.w(TABLES + 4, (TABLES + 0x4400) | 1);
    await q.w(IOMMU + 0x50, TABLES);
    await q.w(IOMMU + 0x30, 0);
    await q.w(IOMMU + 0x20, 1);
    const window = { luma: 0, out: 1 << 20, room };
    await prepare(q, width, height, window);
    expect(await encode(q)).toBe(DONE);
    within(await excess(await jpeg(q), image, 90));

    const change = async (entry: number, value: number): Promise<void> => {
      await q.w(entry, value);
      await q.w(IOMMU + 0x80, 0xffffffff);
    };
    // A page of the picture, then the output.
    const entry = await q.r(TABLES + 0x4004);
    await change(TABLES + 0x4004, 0);
    await prepare(q, width, height, window);
    expect(await encode(q)).toBe(MB_OVERTIME);
    await q.w(TABLES + 0x4004, entry);
    await change(TABLES + 4, 0);
    await prepare(q, width, height, { ...window, head: false });
    expect(await encode(q)).toBe(FULL);
  });

  test('it does not reach itself or another device by DMA', async () => {
    const q = await Machine.start();
    await q.write(SRC, xrgb(picture(64, 64)));
    for (const device of [VE, DE]) {
      await prepare(q, 64, 64, { luma: device, head: false });
      expect(await encode(q)).toBe(MB_OVERTIME);
      await prepare(q, 64, 64, { out: device, head: false });
      expect(await encode(q)).toBe(FULL);
    }
  });

  test('a machine that is saved in the middle of a picture ends it', async () => {
    const [image, state] = [picture(80, 64), `${newDirectory()}/state`];
    const a = await Machine.start();
    await a.write(SRC, xrgb(image));
    await prepare(a, 80, 64);
    await a.w(VE + 0xb18, 0x00010008);
    await a.step(ENCODE_NS / 2);
    await a.save(state);
    const b = await Machine.start(['-incoming', 'defer']);
    await b.load(state);
    expect(await b.r(VE + 0xb1c)).toBe(PUT_READY);
    await b.step(ENCODE_NS);
    expect(await b.r(VE + 0xb1c)).toBe(PUT_READY | DONE);
    expect(await interrupt(b)).toBe(true);
    within(await excess(await jpeg(b), image, 90));
  });

  test('a reset of the machine ends a picture', async () => {
    const q = await Machine.start();
    await prepare(q, 64, 64, { head: false });
    await q.w(VE + 0xb18, 0x00010008);
    await q.qmp('system_reset');
    await until('the reset', async () => (await q.r(VE)) === 0, 10);
    await q.step(2 * ENCODE_NS);
    expect(await q.r(VE + 0xb1c)).toBe(PUT_READY);
    expect(await idle(q)).toBe(IDLE);
    expect(await q.r(VE + 0xf0)).toBe(VERSION);
    expect(await interrupt(q)).toBe(false);
  });

  test('random registers: every start ends', async () => {
    const q = await Machine.start();
    const random = new Random(0x5eed);
    await q.write(SRC, random.randbytes(0x20000));
    const known = [
      0x000, 0x004, 0xa00, 0xa04, 0xa08, 0xa14, 0xa2c, 0xa78, 0xa7c, 0xb04, 0xb14, 0xb18, 0xb1c, 0xb20, 0xb80, 0xb84, 0xb88, 0xb8c, 0xb90, 0xbe0, 0xbe4,
    ];
    const good = [
      0, 1, 0xf, 0xff, 0xc0, SRC, OUT, OUT + 0xffff, VE, IOMMU, 0x80000000, 0x00010008, 0x00010801, 0x00012001, 0x00010101, 0x00040004, 0xffffffff,
    ];
    const ends = new Map([DONE, FULL, MB_OVERTIME, OVERTIME].map((end) => [end, 0]));
    const start = now();
    for (let i = 0; i < 400; i++) {
      expect(now() - start).toBeLessThan(40);
      await prepare(q, 16 * random.randint(1, 6), 16 * random.randint(1, 6), { head: false, format: random.choice([XRGB, NV12]) });
      for (let writes = random.choice([0, 1, 1, 2, 4, 16]); writes; writes--) {
        const offset = random.random() < 0.9 ? random.choice(known) : random.randrange(0, 0x2000, 4);
        await q.w(VE + offset, random.random() < 0.6 ? random.choice(good) : random.getrandbits(32));
        await q.r(VE + offset);
      }
      await q.step(ENCODE_NS);
      await q.w(VE, 0xc0);
      await q.w(VE + 0xb1c, 0xf);
      await q.w(VE + 0xb18, 0x00010008);
      await q.step(ENCODE_NS);
      expect(await idle(q)).toBe(IDLE);
      const end = (await q.r(VE + 0xb1c)) & 0xf;
      ends.set(end, (ends.get(end) ?? 0) + 1);
    }
    // Each of the four ends, and no other.
    expect(ends.size).toBe(4);
    expect(Math.min(...ends.values())).toBeGreaterThan(0);
  }, 60_000);
});
