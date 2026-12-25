// Register-level tests of the display, TWI and touch models over qtest.
//
// No guest code runs: registers are programmed directly and virtual time is
// stepped, so results do not depend on host speed. Each test starts its own
// QEMU. Skipped without the emulator (AD5M_QEMU).
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { Connection } from '../lib/connection.ts';
import { QEMU, ROOT } from '../lib/paths.ts';
import { type Json, Qmp } from '../lib/qmp.ts';
import { QtestLink } from '../lib/qtest.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { Twin } from '../lib/twin.ts';

const LIMIT = 20;
const [W, H] = [800, 480];
const LAST = ((H - 1) << 16) | (W - 1);
const FRAME_BYTES = W * H * 4;

const DRAM = 0x40000000;
const FB = 0x44000000;
const DE = 0x5000000;
const MIX = DE + 0x100000;
const [BLD, VI, UI] = [MIX + 0x1000, MIX + 0x2000, MIX + 0x3000];
const LCD = 0x5461000;
const IOMMU = 0x2010000;
const TPADC = 0x2009c00;
const LOGO = 0x448ee000;
const PWM = 0x2000c00;
const GICD_PENDING = 0x3021200;
const FRAME_NS = Math.floor((928 * 525 * 1e9) / 33_000_000);
/** What tslib gets from our root filesystem. */
const POINTERCAL = join(ROOT, 'tools/rootfs/overlay/opt/tslib-1.12/etc/pointercal');

let dir: string;
let machine: Machine | undefined;

beforeEach(() => {
  dir = temporary('display');
});
afterEach(async () => {
  await machine?.close();
  machine = undefined;
  discard(dir);
});

const drawing = (name: string, body: (m: Machine) => Promise<void>, args: (dir: string) => string[] = () => []): void =>
  test.skipIf(!existsSync(QEMU))(name, async () => {
    machine = await Machine.open(args(dir));
    await body(machine);
  }, 60_000);

/** Little-endian words. */
const words = (...values: number[]): Buffer => {
  const out = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => out.writeUInt32LE(v >>> 0, 4 * i));
  return out;
};
const solid = (color: number, pixels: number): Buffer => Buffer.alloc(4 * pixels, words(color));

/** A picture as RGB triples. */
class Picture {
  constructor(private readonly pixels: Buffer) {}

  at(x: number, y: number): number {
    return this.pixels.readUIntBE((y * W + x) * 3, 3);
  }

  shows(argb: Buffer): boolean {
    const want = Buffer.alloc((argb.length / 4) * 3);
    for (let i = 0; i < argb.length / 4; i++) want.writeUIntBE(argb.readUInt32LE(4 * i) & 0xffffff, 3 * i, 3);
    return this.pixels.equals(want);
  }
}

class Machine extends QtestLink {
  private constructor(link: Connection, private readonly qemu: Child, readonly qmp: Qmp, readonly twin: Twin) {
    super(link);
  }

  static async open(args: readonly string[]): Promise<Machine> {
    const at = (name: string): string => join(dir, name);
    const qemu = start([
      QEMU, '-M', `ad5m,twin=${at('twin')}`, '-display', 'none', '-serial', 'null', '-accel', 'qtest', '-qtest-log', '/dev/null',
      '-qtest', `unix:${at('qtest')},server=on,wait=off`, '-qmp', `unix:${at('qmp')},server=on,wait=off`, ...args,
    ]);
    try {
      const alive = mustRun(qemu);
      const [link, qmp] = [await Connection.open(at('qtest'), LIMIT, LIMIT, alive), await Qmp.open(at('qmp'), LIMIT, alive)];
      return new Machine(link, qemu, qmp, await Twin.open(at('twin'), LIMIT, alive));
    } catch (e) {
      await stop(qemu, LIMIT);
      throw e;
    }
  }

  override async close(): Promise<void> {
    super.close();
    this.qmp.close();
    await stop(this.qemu, LIMIT);
  }

  async frame(count = 1): Promise<void> {
    for (let i = 0; i < count; i++) await this.step(FRAME_NS);
  }

  async screen(): Promise<Picture> {
    const path = join(dir, 'shot.ppm');
    await this.qmp.call('screendump', { filename: path });
    const data = readFileSync(path);
    const head = 'P6\n800 480\n255\n';
    expect(data.toString('latin1', 0, head.length)).toBe(head);
    return new Picture(data.subarray(head.length));
  }

  /** The state that is published every 5 ms. */
  async published(): Promise<Awaited<ReturnType<Twin['state']>>> {
    await this.step(5_000_000);
    return this.twin.state();
  }

  async pending(spi: number): Promise<number> {
    const irq = spi + 32;
    return ((await this.r(GICD_PENDING + (irq >> 5) * 4)) >>> (irq & 31)) & 1;
  }

  // Panel and mixer as the stock kernel leaves them

  async on(pipes: { vi?: boolean; background?: number } = {}): Promise<void> {
    const writes: [addr: number, value: number][] = [
      [LCD + 0x44, 0xf0000006], [LCD + 0x48, ((W - 1) << 16) | (H - 1)], [LCD + 0x4c, ((928 - 1) << 16) | (88 - 1)],
      [LCD + 0x50, ((525 * 2) << 16) | (35 - 1)], [LCD + 0x08, 0], [LCD + 0x40, (1 << 31) | (31 << 4)], [LCD, 1 << 31],
      [MIX + 0x0c, LAST], [BLD + 0x88, pipes.background ?? 0xff000000], [BLD + 0x8c, LAST],
      [BLD + 0x80, 0x0010], // pipe 0 = VI, pipe 1 = UI
      ...[0, 4, 8, 12].map((i): [number, number] => [BLD + 0x90 + i, 0x03010301]),
      [BLD + 0x04, 0xff000000], [BLD + 0x08, LAST], [BLD + 0x18, LAST], [MIX, 1],
      [BLD, 1 | (pipes.vi ? 1 << 8 : 0) | (1 << 9)],
    ];
    for (const [addr, value] of writes) await this.w(addr, value);
  }

  async layer(base: number, { pitch = W * 4, w = W, h = H, x = 0, y = 0, attr = 0xff000001 } = {}): Promise<void> {
    for (const [i, value] of [attr, ((h - 1) << 16) | (w - 1), (y << 16) | x, pitch, base].entries()) await this.w(UI + 4 * i, value);
    await this.w(UI + 0x88, LAST);
  }

  commit(): Promise<void> {
    return this.w(MIX + 8, 1);
  }

  async show(): Promise<Picture> {
    await this.commit();
    await this.frame(2);
    return this.screen();
  }

  /** Moves the pointer, and presses or releases it. */
  async point(x: number, y: number, down: boolean): Promise<void> {
    const axis = (name: string, v: number, size: number): Json => ({ type: 'abs', data: { axis: name, value: Math.floor((v * 32767) / (size - 1)) } });
    await this.qmp.call('input-send-event', { events: [axis('x', x, W), axis('y', y, H), { type: 'btn', data: { button: 'left', down } }] });
  }
}

function pattern(seed = 0): Buffer {
  const out = Buffer.alloc(FRAME_BYTES);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) out.writeUInt32LE((0xff000000 | ((x & 0xff) << 16) | ((y & 0xff) << 8) | ((x * 7 + y * 3 + seed) & 0xff)) >>> 0, (y * W + x) * 4);
  }
  return out;
}

/** Numbers of the 32 KiB blocks of DRAM from `addr` on. */
const blocks = (addr: number, size: number): number[] => Array.from({ length: Math.ceil(size / 32768) }, (_, i) => ((addr - DRAM) >> 15) + i);

drawing('a frame waits for the commit, and so does panning', async (m) => {
  const [a, b] = [pattern(), pattern(99)];
  await m.write(FB, Buffer.concat([a, b]));
  await m.on();
  await m.layer(FB);
  await m.frame(2);
  expect((await m.screen()).at(5, 5), 'nothing shows before the commit').toBe(0);
  expect((await m.show()).shows(a), 'first buffer').toBeTrue();
  expect(await m.r(MIX + 8), 'commit bit clears itself').toBe(0);
  await m.w(UI + 16, FB + FRAME_BYTES);
  await m.frame(2);
  expect((await m.screen()).shows(a), 'address change waits for commit').toBeTrue();
  expect((await m.show()).shows(b), 'second buffer after panning').toBeTrue();
});

drawing('only changed frames are composed and counted', async (m) => {
  await m.on();
  await m.layer(FB);
  await m.write(FB, pattern());
  await m.commit();
  await m.frame(3);
  const { fb_seq: seq } = await m.published();
  await m.frame(10);
  expect((await m.published()).fb_seq, 'idle frames are not composed').toBe(seq);
  const at = (100 * W + 10) * 4;
  await m.write(FB + at, words(0xff123456));
  await m.frame(2);
  expect((await m.published()).fb_seq, 'one write, one frame').toBe(seq + 1);
  expect((await m.screen()).at(10, 100), 'written pixel').toBe(0x123456);
  expect(m.twin.view.getUint32(m.twin.head.off_fb + at, true), 'twin framebuffer').toBe(0xff123456);
  await m.write(FB + at, words(0xff123456));
  await m.frame(2);
  expect((await m.published()).fb_seq, 'the same pixels again are no new frame').toBe(seq + 1);
  // Every KiB of a page counts: the dirty bitmap is finer than the DE's pages.
  for (let kib = 0; kib < 8; kib++) {
    await m.write(FB + 0x20000 + kib * 1024, words(0xff654321));
    await m.frame(2);
    const i = 0x20000 / 4 + kib * 256;
    expect((await m.screen()).at(i % W, Math.floor(i / W)), `write at ${kib} KiB`).toBe(0x654321);
  }
});

drawing('the scanout counts as DRAM traffic', async (m) => {
  await m.on();
  await m.layer(FB);
  await m.write(FB, pattern());
  await m.commit();
  await m.frame(4);
  const before = m.twin.dram();
  expect([...before.keys()], 'blocks of the framebuffer').toEqual(blocks(FB, FRAME_BYTES));
  await m.frame(5);
  expect([...m.twin.dram()], 'once per frame, also without a change').toEqual([...before].map(([i, n]) => [i, n + 5]));
  await m.w(MIX, 0);
  await m.step(3_000_000_000);
  expect(m.twin.dram().size, 'none when the mixer is off').toBe(0);
});

drawing('pixel formats', async (m) => {
  await m.on();
  const [r, g, b] = [0x33, 0x66, 0xcc];
  const want = 0x3366cc;
  const p565 = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
  const back = ((((r >> 3) * 0x21) >> 2) << 16) | ((((g >> 2) * 0x41) >> 4) << 8) | (((b >> 3) * 0x21) >> 2);
  const cases: [format: number, pixel: Buffer, color: number][] = [
    [0, words(0xff3366cc), want], [1, words(0xffcc6633), want], [2, words(0x3366ccff), want], [3, words(0xcc6633ff), want],
    [4, words(0x003366cc), want], [8, Buffer.from([b, g, r]), want], [9, Buffer.from([r, g, b]), want],
    [10, Buffer.from([p565 & 0xff, p565 >> 8]), back],
  ];
  for (const [format, pixel, color] of cases) {
    await m.write(FB, Buffer.alloc(64 * pixel.length, pixel));
    await m.layer(FB, { pitch: 64, w: 16, h: 1, attr: 0xff000001 | (format << 8) });
    expect((await m.show()).at(3, 0), `format ${format}`).toBe(color);
  }
});

drawing('position, alpha and order of layers', async (m) => {
  await m.on({ vi: true, background: 0xff0000ff });
  // VI: opaque green 100x100 at 50,50. UI: half red 100x100 at 100,100.
  await m.write(FB, solid(0xff00ff00, 10000));
  await m.write(FB + 0x20000, solid(0x80ff0000, 10000));
  for (const [reg, value] of [[0, 0xff008001], [4, (99 << 16) | 99], [8, (50 << 16) | 50], [12, 400], [0x18, FB], [0xe8, LAST]] as const) await m.w(VI + reg, value);
  await m.layer(FB + 0x20000, { pitch: 400, w: 100, h: 100, x: 100, y: 100 });
  const s = await m.show();
  expect(s.at(49, 60), 'bottom fill colour').toBe(0);
  expect(s.at(60, 60), 'video layer').toBe(0x00ff00);
  expect(s.at(120, 120), 'half red over green').toBe(0x807f00);
  expect(s.at(180, 180), 'half red over the fill colour').toBe(0x800000);
  // Global alpha 0x40 replaces the pixel alpha.
  await m.w(UI, 0x40000003);
  expect((await m.show()).at(180, 180), 'global alpha').toBe(0x400000);
});

drawing('the scaler doubles a layer', async (m) => {
  await m.on();
  const [w, h] = [400, 240];
  const image = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) image.writeUInt32LE((0xff000000 | ((Math.floor(x / 200) * 80) << 16) | ((Math.floor(y / 120) * 80) << 8)) >>> 0, (y * w + x) * 4);
  }
  await m.write(FB, image);
  await m.layer(FB, { pitch: 1600, w, h });
  const [size, gsu] = [((h - 1) << 16) | (w - 1), DE + 0x140000];
  await m.w(UI + 0x88, size);
  await m.w(gsu + 0x40, LAST);
  await m.w(gsu + 0x80, size);
  await m.w(gsu, 1);
  const s = await m.show();
  expect([s.at(399, 239), s.at(400, 239), s.at(399, 240), s.at(799, 479)]).toEqual([0, 0x500000, 0x005000, 0x505000]);
});

drawing('the display reads through the IOMMU', async (m) => {
  const [ttb, l2, iova, other] = [0x43000000, 0x43010000, 0xfe000000, 0x42000000];
  const image = pattern();
  const pages = Math.ceil(image.length / 4096);
  // Scatter the pages in reverse order.
  await m.w(IOMMU + 0x50, ttb);
  for (let t = 0; t < Math.ceil(pages / 256); t++) await m.w(ttb + ((iova >>> 20) + t) * 4, (l2 + t * 1024) | 1);
  for (let i = 0; i < pages; i++) {
    const pa = FB + (pages - 1 - i) * 4096;
    await m.w(l2 + i * 4, pa | 0xe);
    await m.write(pa, image.subarray(i * 4096, (i + 1) * 4096));
  }
  await m.w(IOMMU + 0x30, 0x7f & ~(1 << 2));
  await m.w(IOMMU + 0x100, 0x3ffff);
  await m.w(IOMMU + 0x20, 1);
  await m.on();
  await m.layer(iova);
  expect((await m.show()).shows(image), 'scattered pages').toBeTrue();
  const traffic = (): number[] => [...m.twin.dram().keys()];
  expect(traffic(), 'physical blocks').toEqual(blocks(FB, image.length));
  // Swap one page and invalidate.
  await m.write(other, solid(0xffabcdef, 1024));
  await m.w(l2, other | 0xe);
  await m.w(IOMMU + 0x98, 1);
  await m.frame(2);
  expect((await m.screen()).at(0, 0), 'remapped page').toBe(0xabcdef);
  expect(traffic(), 'block of the remapped page').toEqual([...blocks(other, 4096), ...blocks(FB, image.length)]);
  await m.w(l2, 0);
  await m.w(IOMMU + 0x98, 1);
  await m.frame(2);
  expect(((await m.r(IOMMU + 0x108)) >> 17) & 1, 'invalid page raises a fault').toBe(1);
  await m.w(IOMMU + 0x30, 0x7f);
  await m.layer(FB);
  expect((await m.show()).at(1, 0), 'bypass').toBe(image.readUInt32LE((pages - 1) * 4096 + 4) & 0xffffff);
});

drawing('timing and interrupt of the TCON', async (m) => {
  const flags = LCD + 4;
  const flag = async (bit: number): Promise<number> => ((await m.r(flags)) >>> bit) & 1;
  await m.w(flags, 1 << 31);
  await m.on();
  await m.step(FRAME_NS - 20_000);
  expect(await flag(15), 'no vblank before the frame ends').toBe(0);
  expect(((await m.r(LCD + 0xfc)) >> 16) & 0xfff, 'last line').toBe(524);
  await m.step(40_000);
  expect(await flag(15), 'vblank at 67.7 Hz').toBe(1);
  expect(await m.pending(90), 'TCON-LCD is SPI 90').toBe(1);
  await m.w(flags, 1 << 31);
  expect((await m.r(flags)) & 0xffff, 'writing 0 clears the flag').toBe(0);
  expect(await m.pending(90), 'interrupt drops').toBe(0);
  let count = 0;
  for (let i = 0; i < 100; i++) {
    await m.step(10_000_000);
    count += await flag(15);
    await m.w(flags, 1 << 31);
  }
  expect([67, 68], 'frames in one second').toContain(count);
  await m.w(LCD + 8, 200 << 16);
  await m.w(flags, 1 << 29);
  await m.frame();
  expect(await flag(13), 'line interrupt flag').toBe(1);
  expect(await m.pending(90), 'line interrupt').toBe(1);
});

drawing('backlight and buzzer', async (m) => {
  const light = async (): Promise<number> => Math.round((await m.published()).lcd_backlight * 1000) / 1000;
  const buzzer = async (): Promise<number> => Math.round((await m.published()).buzzer_hz * 1000) / 1000;
  const channel = async (n: number, control: number, active: number): Promise<void> => {
    await m.w(PWM + 0x100 + n * 0x20, control);
    await m.w(PWM + 0x104 + n * 0x20, (479 << 16) | active);
    for (const enable of [PWM + 0x40, PWM + 0x80]) await m.w(enable, (await m.r(enable)) | (1 << n));
  };
  expect(await light(), 'off').toBe(0);
  await channel(7, 0, 0); // stock UI: active low, brightness 0
  expect(await light(), 'held high').toBe(1);
  await channel(7, 0, 120);
  expect(await light(), 'active low').toBe(0.75);
  await channel(7, 1 << 8, 120);
  expect(await light(), 'active high').toBe(0.25);
  expect(await buzzer(), 'silent').toBe(0);
  await channel(3, 0, 240);
  expect(await buzzer(), 'another channel').toBe(0);
  await channel(6, 0, 240);
  expect(await buzzer(), '24 MHz / 480').toBe(50000);
  await channel(6, 0, 0);
  expect(await buzzer(), 'steady level is silent').toBe(0);
});

drawing('the screen is dark while the TCON is off', async (m) => {
  await m.write(FB, solid(0xffffffff, W * H));
  await m.on();
  await m.layer(FB);
  expect((await m.show()).at(9, 9), 'on').toBe(0xffffff);
  await m.w(LCD, 0);
  expect((await m.screen()).at(9, 9), 'TCON off').toBe(0);
  await m.w(LCD, 1 << 31);
  await m.frame(2);
  expect((await m.screen()).at(9, 9), 'on again').toBe(0xffffff);
});

/** GT911 behind the TWI packet engine, as i2c-sunxi drives it. */
class Touch {
  private constructor(private readonly m: Machine, private readonly twi: number) {}

  static async open(m: Machine, twi: number): Promise<Touch> {
    await m.w(twi + 0x210, (1 << 12) | (5 << 8)); // 200 kHz
    await m.w(twi + 0x204, 1);
    await m.w(twi + 0x218, 0);
    await m.w(twi + 0x200, 1);
    return new Touch(m, twi);
  }

  /** Starts a transfer to the slave: the register, `data`, and `size` as the engine takes it. */
  private async begin(slave: number, reg: number, size: number, data: Uint8Array = new Uint8Array(0)): Promise<void> {
    await this.m.w(this.twi + 0x208, slave);
    await this.m.w(this.twi + 0x20c, (2 << 16) | size);
    for (const byte of [reg >> 8, reg & 0xff, ...data]) await this.m.cmd(`writeb 0x${(this.twi + 0x300).toString(16)} 0x${byte.toString(16)}`);
    await this.m.w(this.twi + 0x200, (1 << 31) | 1);
  }

  /** Null without an acknowledge. */
  async read(reg: number, size: number, slave = 0x14): Promise<Buffer | null> {
    const { m, twi } = this;
    await this.begin((slave << 9) | (1 << 8), reg, size);
    const out: number[] = [];
    for (let i = 0; i < 200; i++) {
      await m.step(1_000_000);
      for (let n = ((await m.r(twi + 0x21c)) >> 16) & 0x3f; n > 0; n--) out.push(Number((await m.cmd(`readb 0x${(twi + 0x304).toString(16)}`))[0]));
      const pending = await m.r(twi + 0x214);
      if (pending & 2) {
        await m.w(twi + 0x214, 0xf);
        await m.w(twi + 0x21c, (1 << 22) | (1 << 5));
        return null;
      }
      if (pending & 1 && out.length === size) {
        await m.w(twi + 0x214, 0xf);
        return Buffer.from(out);
      }
    }
    throw new Error(`read of 0x${reg.toString(16)}: ${out.length} of ${size} bytes`);
  }

  async write(reg: number, data: Uint8Array): Promise<void> {
    await this.begin(0x14 << 9, reg, data.length, data);
    for (let i = 0; i < 100; i++) {
      await this.m.step(1_000_000);
      const pending = (await this.m.r(this.twi + 0x214)) & 3;
      if (!pending) continue;
      await this.m.w(this.twi + 0x214, 0xf);
      expect(pending, 'write completes').toBe(1);
      return;
    }
    throw new Error('TWI transfer did not finish');
  }

  /** Waits for one report and acknowledges it: the contacts, and the place of the first. */
  async report(): Promise<number[] | null> {
    for (let i = 0; i < 10; i++) {
      const r = (await this.read(0x814e, 10))!;
      if (r[0]! & 0x80) {
        await this.write(0x814e, new Uint8Array(1));
        const contacts = r[0]! & 0xf;
        return contacts ? [contacts, r.readUInt16LE(2), r.readUInt16LE(4)] : [0];
      }
      await this.m.step(10_000_000);
    }
    return null;
  }
}

drawing('GT911 on a TWI bus', async (m) => {
  // The device sits on one of four buses with the same name.
  const found: Touch[] = [];
  for (let n = 0; n < 4; n++) {
    const bus = await Touch.open(m, 0x2502000 + n * 0x400);
    if (await bus.read(0x8140, 6)) found.push(bus);
  }
  expect(found, 'buses with a device at 0x14').toHaveLength(1);
  const [t] = found as [Touch];
  expect((await t.read(0x8140, 6))!.toString('latin1', 0, 4), 'product ID').toBe('911\0');
  expect(await t.read(0x8140, 6, 0x15), 'wrong address is not acked').toBeNull();
  const config = (await t.read(0x8047, 240))!;
  expect([config.readUInt16LE(1), config.readUInt16LE(3)], 'configured resolution').toEqual([W, H]);
  expect(config.subarray(0, 185).reduce((a, b) => a + b, 0) & 0xff, 'configuration checksum').toBe(0);
  expect(await t.report(), 'no report without a touch').toBeNull();
  // A tap shorter than one scan must still show as down and up.
  await m.point(400, 240, true);
  await m.point(400, 240, false);
  const [contacts, x, y] = (await t.report())!;
  expect(contacts).toBe(1);
  expect(Math.abs(x! - 400), `touch at ${x},${y}`).toBeLessThanOrEqual(1);
  expect(Math.abs(y! - 240), `touch at ${x},${y}`).toBeLessThanOrEqual(1);
  expect(await t.report(), 'release').toEqual([0]);
  expect(await t.report(), 'quiet after the release').toBeNull();
}, () => ['-device', 'gt911,bus=i2c,address=0x14']);

function bmp(w: number, h: number, data: Uint8Array, bits = 24): Buffer {
  const head = Buffer.alloc(54);
  head.write('BM');
  head.writeUInt32LE(54 + data.length, 2);
  head.writeUInt32LE(54, 10);
  head.writeUInt32LE(40, 14);
  head.writeInt32LE(w, 18);
  head.writeInt32LE(h, 22);
  head.writeUInt16LE(1, 26);
  head.writeUInt16LE(bits, 28);
  head.writeUInt32LE(data.length, 34);
  return Buffer.concat([head, data]);
}

/** 3x2, bottom-up with padded rows. */
const SMALL = bmp(3, 2, Buffer.from([1, 2, 3, 2, 0, 0, 3, 0, 0, 0, 0, 0, 4, 0, 0, 5, 0, 0, 6, 0, 0, 0, 0, 0]));
const logoArgument = (path: string): string[] => ['-global', `t113-de.boot-logo=${path}`];

drawing('the boot logo is centred on the screen', async (m) => {
  const row = async (y: number): Promise<number[]> => {
    const out: number[] = [];
    for (let x = 398; x < 402; x++) out.push(await m.r(LOGO + (y * W + x) * 4));
    return out;
  };
  expect(await row(239), 'top row is stored last; nothing beside it').toEqual([0xff000004, 0xff000005, 0xff000006, 0]);
  expect((await row(240)).slice(0, 3), 'bottom row').toEqual([0xff030201, 0xff000002, 0xff000003]);
}, (at) => {
  const path = join(at, 'logo.bmp');
  writeFileSync(path, SMALL);
  return logoArgument(path);
});

const farOffset = Buffer.from(SMALL);
farOffset.fill(0xff, 10, 14);
test.skipIf(!existsSync(QEMU)).each<[string, Uint8Array]>([
  ['truncated', SMALL.subarray(0, -1)],
  ['header only', SMALL.subarray(0, 54)],
  ['empty', new Uint8Array(0)],
  ['32 bit', bmp(3, 2, new Uint8Array(24), 32)],
  ['too wide', bmp(801, 1, new Uint8Array(2404))],
  ['height INT_MIN', bmp(3, -(2 ** 31), new Uint8Array(24))],
  ['offset', farOffset],
])('a boot logo is refused: %s', (_, content) => {
  const path = join(dir, 'bad.bmp');
  writeFileSync(path, content);
  const command = [QEMU, '-M', 'ad5m', '-display', 'none', '-serial', 'null', '-accel', 'qtest', ...logoArgument(path)];
  const { exitCode, stderr } = Bun.spawnSync(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: LIMIT * 1000 });
  expect(exitCode).toBe(1);
  expect(stderr.toString()).toContain('boot logo:');
}, 30_000);

// As sun4i-ts.c and tslib with our own pointercal read it.
drawing('the resistive touch panel', async (m) => {
  const cal = readFileSync(POINTERCAL, 'utf8').trim().split(/\s+/).map(Number);
  const place = (i: number, x: number, y: number): number => Math.floor((cal[i]! * x + cal[i + 1]! * y + cal[i + 2]!) / 65536);
  await m.w(TPADC + 0x04, 1 << 5);
  await m.w(TPADC + 0x10, 0x70112 | (1 << 7) | 1);
  /** The places read until the panel is released, or null without a contact. */
  const contact = async (): Promise<[number, number][] | null> => {
    const points: [number, number][] = [];
    for (let i = 0; i < 60; i++) {
      await m.step(2_000_000);
      if (!(await m.pending(62))) continue;
      const status = await m.r(TPADC + 0x14);
      if ((status >> 16) & 1) {
        const [x, y] = [await m.r(TPADC + 0x24), await m.r(TPADC + 0x24)];
        points.push([place(0, x, y), place(3, x, y)]);
      }
      await m.w(TPADC + 0x14, status);
      if (status & 2) return points;
    }
    return null;
  };
  expect(await contact(), 'idle').toBeNull();
  for (const [x, y] of [[400, 338], [5, 5], [795, 475]] as const) {
    await m.point(x, y, true);
    await m.point(x, y, false);
    const points = (await contact()) ?? [];
    expect(points.length, 'samples in a tap').toBeGreaterThanOrEqual(3);
    for (const [px, py] of points) expect(Math.max(Math.abs(px - x), Math.abs(py - y)), `tap at ${x},${y} read as ${px},${py}`).toBeLessThanOrEqual(2);
  }
  expect(await contact(), 'idle again').toBeNull();
});
