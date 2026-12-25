// Writes hostile values into the device registers of the machine.
//
// A guest may write what it likes: QEMU has to stay alive and to answer. Each
// round takes one device and one seed. It fills a window of RAM with pointers
// into itself and small numbers, and mixes writes of such values to any register
// with jobs that a driver could start, in which some values are replaced. The
// time runs in between, the host shows pictures to the camera and pulls and plugs
// the USB devices, and in the middle the machine is saved and loaded in a new
// process. Best with a QEMU built with --enable-asan --enable-ubsan. The seed of
// a failed round is printed; it gives the same accesses again.
//
// AD5M_QEMU selects the binary, FUZZ_LIMIT the seconds for one access or step.
// SPDX-License-Identifier: GPL-2.0-or-later

import { writeFileSync } from 'node:fs';
import { numberFrom, parse, run, UsageError } from '../../tools/image/args.ts';
import { type Json, QmpError } from '../lib/qmp.ts';
import { Random } from '../lib/random.ts';
import { now } from '../lib/wait.ts';
import { closeAll, DRAM, Machine, newDirectory, words } from './machine.ts';

const USAGE = `usage: bun tests/soc/fuzz-mmio.ts [--seconds N] [--seed N] [--steps N] [--rounds N] [DEVICE...]
  --seconds N  start no new seed after this time, default 50
  --seed N     the first seed, default 0
  --steps N    of a round, default 600
  --rounds N   seeds; default: until the time is over`;

const LIMIT = Number(process.env.FUZZ_LIMIT ?? 15);
const SMALL = [0, 1, 2, 3, 4, 7, 8, 15, 16, 31, 32, 63, 64, 255, 256, 511, 512, 4095, 4096];
const EDGE = [0x7fffffff, 0x80000000, 0xffffffff, 0xfffffffc, 0xfffff000, 0x00010001];

const [CAMERA, STICK] = ['/machine/usb-camera', '/machine/usb-stick'];
/** What the person at the machine or the page does. */
const HOST = {
  pullCamera: [CAMERA, 'attached', false], plugCamera: [CAMERA, 'attached', true],
  pullStick: [STICK, 'plugged', false], plugStick: [STICK, 'plugged', true],
  picture: [CAMERA, 'frame', ''],
} as const;
type HostAction = keyof typeof HOST;

/** A write to an offset from the device, nanoseconds that pass, or an action of the host. */
type Step = readonly [offset: number, value: number] | { ns: number } | { host: HostAction };
type Job = (random: Random, window: number, base: number) => Iterable<Step>;

interface Kind {
  window: number;
  length: number;
  ramEnd: number;
  args: (dir: string) => string[];
  nic: string;
}

const MACHINES = {
  ad5m: {
    window: DRAM + 0x01000000, length: 0x10000, ramEnd: DRAM + (128 << 20), nic: 'user,restrict=on,model=emac',
    args: (dir) => {
      writeFileSync(`${dir}/stick`, new Uint8Array(1 << 20));
      return [
        '-M', 'emmc=hs200', '-drive', 'if=sd,index=0,driver=null-co,read-zeroes=on,size=4294967296',
        '-global', `ad5m-usb-stick.image=${dir}/stick`, '-global', 'ad5m-usb-stick.plugged=on', '-global', 'ad5m-usb-camera.max-rate=30',
      ];
    },
  },
  boards: {
    window: 0x20004000, length: 0x4000, ramEnd: 0x20024000, nic: 'none',
    // Two applications that would loop; under qtest no core runs.
    args: (dir) => {
      writeFileSync(`${dir}/loop.bin`, Buffer.concat([words(0x20002000, 0x08008009, 0xe7fee7fe, 0xe7fee7fe), Buffer.alloc(1024)]));
      return ['-M', `ad5m-boards,eboard-app=${dir}/loop.bin`, '-kernel', `${dir}/loop.bin`];
    },
  },
} satisfies Record<string, Kind>;

interface Device {
  base: number;
  length: number;
  job?: Job;
  machine: Kind;
  /** Devices that get a part of the accesses. */
  partners: readonly string[];
}

/** One write per word, from `at` on. */
const block = (at: number, ...values: number[]): Step[] => values.map((v, i) => [at + 4 * i, v] as const);

/** A picture for the JPEG encoder, see prepare() in encoder.test.ts. */
const encoder: Job = function* (random, win) {
  const [w, h] = random.choice([[1, 1], [4, 3], [40, 30], [50, 2]] as const);
  yield* [
    [0x000, 0xc0], [0xa00, w << 16 | h], [0xa04, w << 16], [0xa14, w], [0xa2c, h << 16 | w], [0xa08, random.choice([0, 16 << 27])], [0xa78, win],
    [0xa7c, win + 0x4000], [0xb14, 0xf], [0xb1c, 0x207], [0xb88, 0], [0xb80, win + 0x100000], [0xb84, win + 0x15ffff], [0xb8c, 0x5e000 * 8],
    [0xb90, random.choice([0, 8, 4096 * 8 - 3])], [0xb04, random.choice([0, 0x40000000, 0x47ff07ff])], [0xbe0, 0],
  ] as Step[];
  for (let n = random.random() < 0.3 ? 128 : 4; n; n--) yield [0xbe4, random.choice([0xffff, 0x1ffff, 0x7fff, 0xffff0001, 0x00100800])];
  yield* [[0xb20, 0xffffffff], [0xb18, 0x10001 | random.randrange(33) << 8], [0xb18, 0x10008], { ns: 2_000_000 }] as Step[];
};

/** Two layers with an optional scaler. The rest is the blender. */
const display: Job = function* (random) {
  const size = 479 << 16 | 799;
  // The timing of the panel, so that a frame comes every 16 ms.
  const tcon = 0x05461000 - 0x05100000;
  yield* [
    [tcon + 0x44, 0xf0000006], [tcon + 0x4c, 1055 << 16 | 45], [tcon + 0x50, 1050 << 16 | 22], [tcon + 0x40, 1 << 31 | 0x100], [tcon, 1 << 31],
    [0x0, 1], [0x1000, 0x301], [0x1080, 0x10], [0x1084, random.randrange(4)], [0x108c, size], [0x1088, 0xff000000],
  ] as Step[];
  for (const pipe of [0, 1]) {
    yield [0x1008 + pipe * 0x10, size];
    yield [0x100c + pipe * 0x10, random.choice([0, 5 << 16 | 7])];
    yield [0x1090 + pipe * 4, random.choice([0x03010301, 0x01010101, 0x02020202])];
  }
  for (const [base, stride, address, window, attribute] of [[0x2000, 0x30, 0x18, 0xe8, 1 << 15], [0x3000, 0x20, 0x10, 0x88, 0]] as const) {
    const layers = random.randrange(3);
    for (let n = 0; n < layers; n++) {
      const at = base + n * stride;
      const [w, h] = random.choice([[800, 480], [1, 1], [33, 7], [400, 240]] as const);
      yield [at + 4, h - 1 << 16 | w - 1];
      yield [at + 8, random.choice([0, 3 << 16 | 2, 0xfffbfffd])];
      yield [at + 12, random.choice([w * 4, w * 4 + 2, 0, 1])];
      yield [at + address, DRAM + random.choice([0, 2, 0x1000, 0x100ffe])];
      yield [at, 1 | attribute | random.randrange(32) << 8 | random.randrange(4) << 1 | random.randrange(4) << 16 | random.getrandbits(8) << 24 | (random.random() < 0.1 ? 1 << 4 : 0)];
    }
    yield [base + window, size];
  }
  for (const scaler of [0x20000, 0x40000]) {
    yield [scaler + 0x80, random.choice([size, 239 << 16 | 399, 0, 8191 << 16 | 8191])];
    yield [scaler + 0x40, random.choice([size, 0, 239 << 16 | 399])];
    yield [scaler, random.choice([0, 0, 1])];
  }
  yield* [[0x8, 1], { ns: 40_000_000 }] as Step[];
};

/** Brings the eMMC to the transfer state, then moves blocks. */
const card: Job = function* (random, win, base) {
  const command = (n: number, argument: number, flags: number): Step[] => [[0x38, 0xffffffff], [0x1c, argument], [0x18, 1 << 31 | flags | n]];
  yield [0x0, 0x30];
  if (random.random() < 0.5) {
    yield* command(0, 0, 0);
    for (let i = 0; i < 3; i++) {
      yield* command(1, 0x40ff8080, 0x40);
      yield { ns: 20_000_000 };
    }
    yield* command(2, 0, 0xc0);
    yield* command(3, 1 << 16, 0x40);
    yield* command(7, 1 << 16, 0x40);
    if (random.random() < 0.5) { // 4 lines, HS200: CMD21 is legal
      yield* command(6, 3 << 24 | 183 << 16 | 1 << 8, 0x40);
      yield* command(6, 3 << 24 | 185 << 16 | 2 << 8, 0x40);
    }
  }
  const count = random.choice([512, 1024, 4096, 0x10000]);
  yield* block(win - base, 1 << 31 | 0x8, 512, win + 0x2000 >> 2, win + 16 >> 2, 1 << 31 | 0x4, 0x1000, win + 0x3000 >> 2, win >> 2);
  yield* [[0x84, win >> 2], [0x10, 512], [0x14, count], [0x58, 0xffff], [0x80, random.choice([0x82, 0])]] as Step[];
  const n = random.choice([17, 18, 24, 25, 8, 6, 21, 35, 36, 38, 23, 12, 13, 56]);
  const write = [24, 25, 56].includes(n) ? 1 << 10 : 0;
  const data = [17, 18, 24, 25, 8, 21, 56].includes(n) ? 1 << 9 : 0;
  yield* command(n, random.choice([0, 8, 0x7fffff, 0x3af0100]), 0x40 | write | data | random.choice([0, 1 << 12]));
  for (let i = 0; i < 4; i++) yield [0x200, 0x55aa55aa];
};

/** Sends an ARP request that the network answers into two descriptors. */
const ethernet: Job = function* (random, win, base) {
  const mem = win - base;
  const [us, them] = ['0a00020f', '0a000202'];
  const frame = Buffer.from(`ffffffffffff 020000000001 0806 0001 0800 06 04 0001 020000000001 ${us} 000000000000 ${them}`.replaceAll(' ', '').padEnd(128, '0'), 'hex');
  yield* block(mem + 0x1000, ...new Uint32Array(Uint8Array.from(frame).buffer));
  const parts = random.choice([[64], [20, 44], [1, 2, 61]] as const);
  let at = win + 0x1000;
  for (const [i, size] of parts.entries()) {
    const [first, last] = [i === 0 ? 1 << 29 : 0, i === parts.length - 1 ? 1 << 30 : 0];
    yield* block(mem + 0x100 + 16 * i, 1 << 31, size | first | last | 3 << 27 | 1 << 31, at, win + 0x100 + 16 * (i + 1));
    at += size;
  }
  yield [mem + 0x100 + 16 * parts.length, 0];
  for (let i = 0; i < 4; i++) yield* block(mem + 0x200 + 16 * i, 1 << 31, random.choice([0, 1, 40, 1536, 2047]), win + 0x2000 + 0x800 * i, win + 0x200 + 16 * ((i + 1) % 4));
  yield* [
    [0x38, random.choice([1, 0, 0x100, 0x200, 0x10, 0x10000])], [0x50, 1 << 31 | 0x0100], [0x54, 2], [0x34, win + 0x200], [0x20, win + 0x100],
    [0x24, 1 << 31], [0x28, 3 << 30], [0x10, 1 << 31], [0x4c, random.getrandbits(16)], [0x48, 1 | random.randrange(32) << 4 | random.randrange(2) << 1],
    [0x14, 3 << 30], { ns: 1_000_000 },
  ] as Step[];
};

/** Control transfers, and data over the endpoints of the device: [endpoint, pid], pid 0 out, 1 in, 2 setup. */
const usb = (bulk: readonly (readonly [number, number])[], pull: HostAction, plug: HostAction): Job =>
  function* (random, win, base) {
    const mem = win - base;
    const [qh, td] = [win + 0x8000, win + 0x8100];
    yield* [[0x50, 1], [0x54, 0x1100], [0x54, 0x1000], [0x10, 0], { host: plug }] as Step[];
    const capture = plug === 'plugCamera' && random.random() < 0.5;
    const turns = capture ? random.randrange(3, 9) : random.randrange(1, 5);
    for (let turn = 0; turn < turns; turn++) {
      let [endpoint, pid, size] = [0, 2, 8];
      let request: readonly [number, number, number, number] | undefined;
      if (capture && turn < 2) { // SET_CONFIGURATION, then VS_COMMIT
        request = turn ? [0x0121, 0x200, 1, 26] : [0x0900, 1, 0, 0];
      } else if (capture) {
        [endpoint, pid, size] = [1, 1, random.choice([0, 1, 2, 511, 512, 0x4000])];
        if (random.random() < 0.7) yield { host: 'picture' };
      } else if (random.random() < 0.4) {
        [endpoint, pid] = random.choice(bulk);
        size = pid === 0 ? 31 : random.choice([13, 36, 512, 0x4000]);
        // A command block of the mass storage class: READ(10) and others
        yield* block(
          mem + 0x9000, 0x43425355, 1, random.choice([0, 512, 4096, 36]), random.choice([0x0a000080, 0x0a000000]) | random.choice([0, 6]) << 24,
          random.choice([0x28, 0x2a, 0x12, 0x25, 0, 0x1a, 0x5a]), random.choice([0, 0x7fffffff]), 1 << 16, 0,
        );
      }
      if (endpoint === 0) {
        const [head, value, index, length] = request ?? random.choice([
          [0x0900, 1, 0, 0], [0x0680, 0x100, 0, 18], [0x0680, 0x200, 0, 255], [0x0680, 0x301, 0x409, 255], [0x0a81, 0, 0, 1], [0x0b01, 0, 1, 0],
          [0x0121, 0x100, 1, 26], [0x0121, 0x200, 1, 26], [0x81a1, 0x100, 1, 26], [0x83a1, 0x100, 1, 48], [0x86a1, 0x200, 1, 1], [0xfea1, 0, 0, 1],
          [0xff21, 0, 0, 0], [0x0102, 0, 0x81, 0], [0x0500, 1, 0, 0],
        ] as const);
        yield* block(mem + 0x9000, value << 16 | head, length << 16 | index);
      }
      const chain = endpoint ? [[pid, size, win + 0x9000]] : [[2, 8, win + 0x9000], [random.choice([0, 1]), random.choice([0, 26, 255]), win + 0xa000], [1, 0, 0]];
      for (const [i, [p, n, buffer]] of (chain as [number, number, number][]).entries()) {
        const next = i === chain.length - 1 ? 1 : td + 0x40 * (i + 1);
        yield* block(mem + 0x8100 + 0x40 * i, next, 1, 0x80 | 3 << 10 | p << 8 | n << 16 | i % 2 << 31, buffer, ...[0, 1, 2, 3].map((j) => win + 0xb000 + 0x1000 * j));
      }
      yield* block(mem + 0x8000, qh | 2, 64 << 16 | 1 << 15 | (endpoint ? 0 : 1 << 14) | 2 << 12 | endpoint << 8, 1 << 30, 0, td, 1, 0);
      yield* [[0x28, qh], [0x10, 0x21]] as Step[];
      if (random.random() < 0.1) yield* [{ ns: random.choice([1, 200_000]) }, { host: pull }];
      yield* [{ ns: random.choice([3_000_000, 80_000_000]) }, [0x10, 0]] as Step[];
    }
  };

/** The table of interrupt lists and one endpoint, also isochronous. */
const ohci: Job = function* (random, win, base) {
  const [mem, iso] = [win - base, random.randrange(2)];
  yield* block(mem, ...Array<number>(32).fill(win + 0x1000));
  const [direction, size] = [random.randrange(4), random.choice([8, 64, 0x400])];
  yield* block(mem + 0x1000, size << 16 | iso << 15 | direction << 11 | random.randrange(3) << 7, 0, win + 0x2000, 0);
  const offsets = [0, 2, 4, 6].map((i) => 0xe000 + size * i | 0xe000 + size * (i + 1) << 16);
  yield* block(mem + 0x2000, iso ? 7 << 24 : random.randrange(3) << 19 | 7 << 21, win + 0x3000, 0, win + 0x3fff, ...offsets);
  yield* [[0x18, win], [0x20, win + 0x1000], [0x28, win + 0x1000], [0x50, 1 << 16], [0x54, 1 << 4], [0x4, 0xbc], [0x8, 6], { ns: 3_000_000 }] as Step[];
};

/** All clocks of the N32G455 on. */
const n32Clocks = (base: number): Step[] => block(0x40021014 - base, 0xffffffff, 0xffffffff, 0xffffffff);

/** A channel for a USART in each direction, and the ADC. */
const n32Dma: Job = function* (random, win, base) {
  yield* n32Clocks(base);
  for (const uart of [0x40013800, 0x40004400, 0x40004800]) yield* [[uart - base, 0], [uart - base + 0x14, 0xc0], [uart - base + 0x08, 0x10], [uart - base + 0x0c, 0x200c]] as Step[];
  for (let channel = 0; channel < 8; channel++) {
    const at = 0x8 + 0x14 * channel;
    yield* [
      [at, 0], [at + 4, random.choice([1, 16, 0xffff])], [at + 8, 0x40000000 + random.choice([0x13804, 0x4404, 0x4804, 0x2084c])],
      [at + 12, win + random.choice([0, 1, 0x20000 - 0x4000 - 2])], [at, 1 | random.getrandbits(14)],
    ] as Step[];
  }
  yield { ns: 5_000_000 };
};

const fixed = (steps: (window: number) => Step[]): Job => (_, win) => steps(win);
const n32 = (...steps: Step[]): Job => (_, __, base) => [...n32Clocks(base), ...steps];
const TIMER = n32([0x28, 0], [0x2c, 1], [0x34, 1], [0x18, 0x68], [0x20, 1], [0x0c, 1], [0x00, 1], { ns: 1_000_000 });
const USART = n32([0x08, 0x10], [0x0c, 0x20ac], [0x04, 0x55], [0x04, 0xaa], { ns: 1_000_000 });
const FLASH = n32([0x04, 0x45670123], [0x04, 0xcdef89ab], [0x10, 2], [0x14, 0x08010000], [0x10, 0x42], [0x10, 1]);
const ADC = n32([0x08, 1], [0x34, 5], [0x08, 0x500001], { ns: 1_000_000 });
const WATCHDOG = n32([0, 0x5555], [4, 0], [8, 5], [0, 0xcccc], { ns: 1_000_000 });

const t113 = (base: number, length: number, job?: Job, ...partners: string[]): Device => ({ base, length, job, machine: MACHINES.ad5m, partners });
const board = (base: number, length: number, job?: Job, ...partners: string[]): Device => ({ base, length, job, machine: MACHINES.boards, partners });

const DEVICES: Record<string, Device> = {
  ve: t113(0x01c0e000, 0xc00, encoder),
  de: t113(0x05100000, 0x4000, display, 'scaler', 'tcon'),
  scaler: t113(0x05120000, 0x100),
  tcon: t113(0x05461000, 0x100, fixed(() => [[0x40, 1 << 31 | 0x10], [0, 1 << 31]]), 'de'),
  iommu: t113(0x02010000, 0x200, fixed((win) => [[0x50, win + 0x4000], [0x20, 1], [0x198, 1], [0x198, 0x101]]), 've', 'de'),
  dmac: t113(0x03002000, 0x500, fixed((win) => [[0x108, win + 4], [0x100, 1]])),
  smhc0: t113(0x04020000, 0x200, card),
  smhc2: t113(0x04022000, 0x200, fixed(() => [[0x18, 0x80002251], [0x80, 0x82]])),
  emac: t113(0x04500000, 0x100, ethernet),
  ehci0: t113(0x04101000, 0x100, usb([[1, 1], [2, 1], [1, 0]], 'pullCamera', 'plugCamera')),
  ehci1: t113(0x04200000, 0x100, usb([[2, 0], [1, 1]], 'pullStick', 'plugStick')),
  schedule: t113(0x04200000, 0x100, fixed((win) => [[0x24, win + 4096], [0x28, win + 4098], [0x50, 1], [0x54, 0x1101], [0x54, 0x1001], [0x10, 0x31]])),
  ohci0: t113(0x04101400, 0x100, fixed((win) => [[0x18, win + 4096], [0x20, win + 4096], [0x28, win + 4096], [0x4, 0xbf], [0x8, 6]])),
  ohci1: t113(0x04200400, 0x100, ohci),
  otg: t113(0x04100000, 0x800),
  twi3: t113(0x02502c00, 0x400, fixed(() => [[0x200, 0x80000001]])),
  spi0: t113(0x04025000, 0x400, fixed(() => [[0x4, 0x83], [0x8, 1 << 31]])),
  tpadc: t113(0x02009c00, 0x30, fixed(() => [[0x4, 0x20]])),
  pio: t113(0x02000000, 0x400),
  pwm: t113(0x02000c00, 0x200),
  ccu: t113(0x02001000, 0x1000),
  timer: t113(0x02050000, 0x100),
  rtc: t113(0x07090000, 0x200),
  uart3: t113(0x02500c00, 0x100),
  ce: t113(0x03040000, 0x200),
  sid: t113(0x03006000, 0x200),
  'n32-dma': board(0x40020000, 0x600, n32Dma, 'n32-usart1', 'n32-adc'),
  'n32-usart1': board(0x40013800, 0x20, USART),
  'n32-usart2': board(0x40004400, 0x20, USART),
  'n32-tim1': board(0x40012c00, 0x70, TIMER),
  'n32-tim2': board(0x40000000, 0x70, TIMER),
  'n32-tim6': board(0x40001000, 0x70, TIMER),
  'n32-adc': board(0x40020800, 0x60, ADC, 'n32-dma'),
  'n32-flash': board(0x40022000, 0x30, FLASH),
  'n32-rcc': board(0x40021000, 0x40, undefined, 'n32-usart1', 'n32-tim2'),
  'n32-gpio': board(0x40010000, 0x2800, TIMER),
  'n32-spi': board(0x40013000, 0x20, USART),
  'n32-bkp': board(0x40006c00, 0x800),
  'n32-iwdg': board(0x40003000, 0x20, WATCHDOG),
  'n32-core': board(0xe000e000, 0x1000),
};
const HOST_OF: Record<string, readonly HostAction[]> = {
  ehci0: ['pullCamera', 'plugCamera', 'picture'], ehci1: ['pullStick', 'plugStick'], ohci0: ['pullCamera', 'plugCamera'], ohci1: ['pullStick', 'plugStick'],
};

function value(random: Random, { window, length, ramEnd }: Kind): number {
  const kind = random.randrange(8);
  switch (kind) {
    case 0: case 1: case 2: return window + random.randrange(0, length, kind ? 4 : 16);
    case 3: return random.choice(SMALL);
    case 4: return random.choice(EDGE);
    case 5: return random.choice(SMALL) << 16 | random.choice(SMALL); // two sizes in one word
    case 6:
      return random.random() < 0.5
        ? random.choice([0, 8, 18, 512, 0x4000]) << 16 | random.randrange(3) << 8 | 0x8c80 // an active USB transfer descriptor
        : random.choice([ramEnd - 4, 0x02010000, 0x0, 0xf0000000]); // end of RAM, registers, nothing
    default: return random.getrandbits(32);
  }
}

/** The machine of one round, which changes when it is saved and loaded. */
class Round {
  private constructor(private q: Machine, private readonly kind: Kind, private readonly random: Random, private readonly args: readonly string[], private readonly log: string[]) {}

  static async start(kind: Kind, random: Random, log: string[]): Promise<Round> {
    const args = ['-serial', 'null', ...kind.args(newDirectory())];
    return new Round(await Round.machine(kind, args), kind, random, args, log);
  }

  private static machine(kind: Kind, args: readonly string[]): Promise<Machine> {
    return Machine.start(args, { nic: ['-nic', kind.nic], limit: LIMIT });
  }

  async fill(): Promise<void> {
    const data = words(...Array.from({ length: 1024 }, () => value(this.random, this.kind)));
    await this.q.write(this.kind.window, Buffer.concat(Array<Buffer>(this.kind.length / data.length).fill(data)));
  }

  private async write(addr: number, v: number): Promise<void> {
    this.log.push(`0x${addr.toString(16)} = 0x${(v >>> 0).toString(16)}`);
    await this.q.w(addr, v);
  }

  private async act(action: HostAction): Promise<void> {
    const [path, property, fixed] = HOST[action];
    let v: Json = fixed;
    if (action === 'picture') {
      // What the camera takes for a JPEG file: FF D8, SOF0 of 640 by 480, SOS, FF D9.
      const size = this.random.choice([23, 24, 511, 512, 16382, 16383, 40000, 614400, 614401]);
      const head = Buffer.from('ffd8ffc0000b0801e002800101 1100ffda0002'.replace(' ', ''), 'hex');
      v = `${this.q.dir}/picture.jpg`;
      writeFileSync(v, Buffer.concat([head, Buffer.alloc(size - head.length - 2), Buffer.from([0xff, 0xd9])]));
      this.log.push(`picture of ${size} bytes`);
    } else {
      this.log.push(`${path} ${property} = ${v}`);
    }
    try {
      await this.q.qmp('qom-set', { path, property, value: v });
    } catch (e) {
      if (!(e instanceof QmpError)) throw e; // it may refuse
    }
  }

  async poke(name: string): Promise<void> {
    const { random, kind, q } = this;
    const { base, length, job } = DEVICES[name]!;
    const hosts = HOST_OF[name];
    if (job && random.random() < 0.05) {
      const broken = random.choice([0, 0.02, 0.1]); // part of the values
      for (const step of job(random, kind.window, base)) {
        if ('ns' in step) await q.step(step.ns);
        else if ('host' in step) await this.act(step.host);
        else await this.write(base + step[0], random.random() < broken ? value(random, kind) : step[1]);
      }
    } else if (hosts && random.random() < 0.02) {
      await this.act(random.choice(hosts));
    } else if (random.random() < 0.15) {
      await q.r(base + random.randrange(0, length, 4));
    } else {
      await this.write(base + random.randrange(0, length, 4), value(random, kind));
    }
  }

  step(ns: number): Promise<void> {
    return this.q.step(ns);
  }

  /** The machine goes on in a new process. */
  async saveAndLoad(): Promise<void> {
    this.log.push('save and load');
    const state = `${newDirectory()}/state`;
    await this.q.save(state);
    const next = await Round.machine(this.kind, [...this.args, '-incoming', 'defer']);
    // The clock of qtest is not saved. Devices count on time that goes forward.
    const [clock] = await this.q.cmd('clock_step 1');
    await next.cmd(`clock_set ${clock}`);
    await next.load(state);
    await this.q.close();
    this.q = next;
  }

  async reset(): Promise<void> {
    this.log.push('reset');
    await this.q.qmp('system_reset');
    await this.q.step(1_000_000);
    await this.q.r(this.kind.window);
  }

  kill(): void {
    this.q.qemu.kill('SIGKILL');
  }
}

async function round(name: string, seed: number, steps: number, log: string[]): Promise<void> {
  const { machine, partners } = DEVICES[name]!;
  const random = new Random(`${name} ${seed}`);
  let round: Round | undefined;
  try {
    round = await Round.start(machine, random, log);
    for (let i = 0; i < steps; i++) {
      if (i % 200 === 0) await round.fill();
      await round.poke(random.choice([name, name, name, ...partners]));
      if (random.random() < 0.1) await round.step(random.choice([1, 1000, 1_000_000, 20_000_000]));
      if (i === Math.floor(steps / 2)) await round.saveAndLoad();
    }
    await round.reset();
  } catch (e) {
    round?.kill();
    throw e;
  } finally {
    await closeAll();
  }
}

await run(USAGE, async (args) => {
  const { values, positionals: names } = parse({
    args, allowPositionals: true,
    options: { seconds: { type: 'string', default: '50' }, seed: { type: 'string', default: '0' }, steps: { type: 'string', default: '600' }, rounds: { type: 'string', default: '0' } },
  });
  const [seconds, first, steps, rounds] = [values.seconds, values.seed, values.steps, values.rounds].map(numberFrom) as [number, number, number, number];
  const unknown = names.filter((name) => !DEVICES[name]);
  if (unknown.length) throw new UsageError(`unknown device ${unknown.join(' ')}`);
  const end = now() + seconds;
  let [done, failed] = [0, 0];
  for (let seed = first; now() < end && (!rounds || seed < first + rounds); seed++) {
    for (const name of names.length ? names : Object.keys(DEVICES)) {
      const log: string[] = [];
      done++;
      try {
        await round(name, seed, steps, log);
      } catch (e) {
        // A mistake of this file, not of the machine.
        if (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError) throw e;
        failed++;
        console.log(`FAIL ${name} --seed ${seed}: ${String(e)}`);
        console.log(`  ${log.slice(-6).join('\n  ')}`);
      }
    }
  }
  console.log(`${done} rounds, ${failed} failed`);
  return failed ? 1 : 0;
});
