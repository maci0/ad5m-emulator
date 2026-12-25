// Boot ROM, DRAM controller, and whole boots.
//
// The cases of the ROM use a small boot0 of our own (probe.S) and no vendor file.
// The whole boots are skipped without their inputs:
//   AD5M_DISK      raw eMMC image of tools/image, never written
//   AD5M_AREA      boot area of tools/bootchain/build.sh
//   AD5M_OWN_AREA  boot area of tools/bootchain/own/build.sh; needs mcopy too
// AD5M_TMP is a directory on a disk for the cases that clone the image.
// AD5M_BOOT_LIMIT is the limit of one boot in seconds, default 300. Several `-t`
// runs side by side are independent.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkBoot0, STAMP, wordSum } from '../../tools/bootchain/bootarea.ts';
import { AD5M_FB_HEIGHT as H, AD5M_FB_WIDTH as W } from '../../web/src/twin/layout.gen.ts';
import { mustRun } from '../lib/child.ts';
import { DISK } from '../lib/paths.ts';
import { decodePng } from '../lib/png.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { Twin } from '../lib/twin.ts';
import { now, until, within } from '../lib/wait.ts';
import { available, closeAll, Machine as Qtest } from '../soc/machine.ts';
import { fromImage, tool } from '../usb/files.ts';
import { copyWithFiles, Machine, makeOverlay, type Options, QEMU_IO } from './machine.ts';

const { AD5M_AREA: AREA, AD5M_OWN_AREA: OWN_AREA, AD5M_TMP } = process.env;
const LIMIT = Number(process.env.AD5M_BOOT_LIMIT ?? '300');
/** For a test of `boots` boots, in ms: every wait in it has its own limit. */
const whole = (boots: number): number => (boots * LIMIT + 240) * 1000;

/** Places of the two copies of boot0. */
const COPIES = [16 * 512, 256 * 512] as const;
const ENTRY = 0x60;
/** probe.S, assembled: 32-bit words. */
const PROBE = `
  ee105fb0 e2055003 e59f40ec e3a06802 e28f00b8 eb00001e e1a00005 eb000021 e28f00ad eb00001a e5960028
  eb00001d e28f00a5 eb000016 e10f0000 eb000019 e28f009c eb000012 ee110f10 eb000015 e28f0094 eb00000e
  ee110f11 eb000011 e28f008a eb00000a e3550000 1a000006 e24f0078 e59f1084 e5810000 e59f1080 e5910000
  e3800002 e5810000 e320f003 eafffffd e4d01001 e3510000 012fff1e e5841000 eafffffa e3a02008 e1a01e20
  e351000a b2811030 a2811057 e5841000 e1a00200 e2522001 1afffff7 e12fff1e 20555043 656d2000 20616964
  70632000 00207273 74637320 0020726c 72637320 65200020 0a0d646e 00000000 02500c00 070005c8 09010000
`.trim().split(/\s+/).map((word) => parseInt(word, 16));

const machines = new Set<Machine>();
const directories: string[] = [];

function directory(below?: string): string {
  directories.push(temporary('bootchain', below));
  return directories.at(-1)!;
}

/** Its sockets are not in AD5M_TMP, whose path may be too long for them. */
function start(options: Options): Machine {
  const m = Machine.start(directory(), options);
  machines.add(m);
  return m;
}

afterEach(async () => {
  await Promise.all([...machines].map((m) => m.close()));
  machines.clear();
  await closeAll();
  directories.splice(0).forEach(discard);
}, 60_000);

/** A boot0 with a correct header. */
function egon(size = 0x2000): Buffer {
  const image = Buffer.alloc(size);
  // A branch to the entry.
  image.writeUInt32LE(0xea000000 + (ENTRY - 8) / 4, 0);
  image.write('eGON.BT0', 4, 'latin1');
  image.writeUInt32LE(STAMP, 0x0c);
  image.writeUInt32LE(size, 0x10);
  PROBE.forEach((word, i) => image.writeUInt32LE(word, ENTRY + 4 * i));
  image.writeUInt32LE(wordSum(image), 0x0c);
  checkBoot0(image);
  return image;
}

function broken(image: Buffer, offset: number, value: number): Buffer {
  const out = Buffer.from(image);
  out[offset]! ^= value;
  return out;
}

describe.skipIf(!available)('boot ROM', () => {
  function withCopies(...copies: Buffer[]): Machine {
    const dir = directory();
    const disk = Buffer.alloc(16 << 20);
    copies.forEach((copy, i) => copy.copy(disk, COPIES[i]!));
    writeFileSync(join(dir, 'disk.img'), disk);
    return start({ drive: join(dir, 'disk.img'), format: 'raw', snapshot: true });
  }

  /** Both copies refused: CPU 0 waits in the download mode of the ROM. */
  async function refused(m: Machine, ...reasons: [string, string]): Promise<void> {
    await m.qmp('query-status');
    let pc = 0;
    for (let i = 0; i < 100 && !(pc >= 0x20 && pc < 0x2c); i++) pc = (await m.regs())[15]!;
    expect(pc).toBeGreaterThanOrEqual(0x20);
    expect(pc).toBeLessThan(0x2c);
    expect(m.text()).toBe('');
    reasons.forEach((why, i) => expect(m.errors()).toContain(`boot0 at eMMC offset 0x${COPIES[i]!.toString(16)}: ${why}`));
  }

  test('starts the first copy: media code of the header, secure SVC, MMU and caches off', async () => {
    const m = withCopies(egon(), egon());
    await m.wait(/CPU 00000001 .* end/, 20);
    for (const cpu of [0, 1]) {
      const line = new RegExp(`CPU 0000000${cpu} media (\\w+) cpsr (\\w+) sctlr (\\w+) scr (\\w+) end`).exec(m.text());
      const [media, cpsr, sctlr, scr] = (line ?? []).slice(1).map((word) => parseInt(word, 16));
      expect({ media, cpsr: cpsr! & 0xdf, sctlr: sctlr! & 0x1005, scr: scr! & 1 }, m.text()).toEqual({ media: 0, cpsr: 0xd3, sctlr: 0, scr: 0 });
    }
    expect(m.errors()).toBe('');
  }, 60_000);

  test('takes the second copy if the first has a bad checksum', async () => {
    const m = withCopies(broken(egon(), 0x100, 1), egon());
    await m.wait(/CPU 00000000 media 00000010 /, 20);
    expect(m.errors()).toContain('offset 0x2000: bad checksum');
  }, 60_000);

  test('refuses a wrong magic and a wrong checksum', async () => {
    await refused(withCopies(broken(egon(), 4, 1), broken(egon(), 0x0c, 1)), 'no eGON header', 'bad checksum');
  }, 60_000);

  test('refuses a bad length', async () => {
    await refused(withCopies(broken(egon(), 0x10, 1), broken(egon(), 0x12, 0xff)), 'bad length', 'bad length');
  }, 60_000);

  test('finds nothing on an empty disk', async () => {
    await refused(withCopies(), 'no eGON header', 'no eGON header');
  }, 60_000);

  test('reads the eMMC again after a reset of the machine', async () => {
    const m = withCopies(egon());
    await m.wait(/CPU 00000001 .* end/, 20);
    await m.qmp('system_reset');
    await m.wait(/CPU 00000001 .* end[^]*CPU 00000001 .* end/, 20);
  }, 60_000);
});

test.skipIf(!available)('DRAM controller: initialization, self refresh and the size field', async () => {
  const q = await Qtest.start();
  const [com, ctl] = [0x03102000, 0x03103000];
  expect([await q.r(ctl + 0x10), await q.r(ctl + 0x18)]).toEqual([0, 0]);
  await q.w(ctl, 0x1f3);
  expect([await q.r(ctl + 0x10), (await q.r(ctl)) & 1, await q.r(ctl + 0x18)]).toEqual([1, 0, 1]);
  await q.w(ctl + 4, 1);
  expect(await q.r(ctl + 0x18)).toBe(3);
  await q.w(com, 0x4308c4);
  expect(await q.r(com)).toBe(0x4308c4);
}, 60_000);

// The register that U-Boot's reset_cpu() writes.
test.skipIf(!available)('soft reset of the watchdog, only with its key', async () => {
  const q = await Qtest.start();
  const [srst, mark] = [0x020500a8, 0x03102000];
  await q.w(mark, 0x5a);
  await q.w(srst, 1);
  expect(await q.r(mark)).toBe(0x5a);
  await q.w(srst, 0x16aa0001);
  await until('reset', async () => (await q.r(mark)) === 0, 5, 0.1);
}, 60_000);

// Init scripts for the root file system, which has no /etc/rebooted at first.
const REBOOT_ONCE = `#!/bin/sh
[ -e /etc/rebooted ] && exit 0
touch /etc/rebooted
(sleep 5; reboot) &
`;
// halt -f asks for no clean end: the kernel's call of SYSTEM_OFF is all that is left.
const POWER_OFF = '#!/bin/sh\n(sleep 5; sync; poweroff -f) &\n';
// The driver starts the watchdog with 16 s, and nobody feeds it after the one write.
const WATCHDOG_ONCE = `#!/bin/sh
[ -e /etc/rebooted ] && exit 0
touch /etc/rebooted
sync
(sleep 5; echo WATCHDOG > /dev/console; echo 1 > /dev/watchdog) &
`;

function withArea(area: string): { dir: string; drive: string } {
  const dir = directory();
  const drive = join(dir, 'disk.qcow2');
  makeOverlay(DISK!, area, drive);
  return { dir, drive };
}

/** The root file system runs `script` after the login prompt. */
function withScript(area: string, script: string): string {
  const dir = directory(AD5M_TMP ?? tmpdir());
  const [copy, drive] = [join(dir, 'disk.img'), join(dir, 'disk.qcow2')];
  copyWithFiles(DISK!, copy, { '/etc/init.d/S99reboot': script });
  makeOverlay(copy, area, drive);
  return drive;
}

// Power on to login with the stock software, no -kernel and no -dtb.
describe.skipIf(!DISK || !AREA)('the printer\'s boot chain', () => {
  const STAGES = [
    /HELLO! BOOT0 is starting/, /dram size =128/, /Loading boot-pkg Succeed\(index=0\)/, /OP-TEE version: 53fe17e2/, /U-Boot 2018\.05/, /DRAM: +128 MiB/,
    /bmp_name=bootlogo\.bmp/, /Loading Environment from SUNXI_FLASH\.\.\. OK/, /Hit any key to stop autoboot/, /Verifying Checksum \.\.\. OK/, /Starting kernel/, /login:/,
  ];

  /** What QEMU says while the stages come, in this order and within one limit. */
  async function boot(stages: readonly RegExp[], spoiled?: number): Promise<string> {
    const { drive } = withArea(AREA!);
    if (spoiled !== undefined) tool([QEMU_IO, '-c', `write -P 0 ${spoiled + 0x100} 512`, drive], undefined, 30);
    const m = start({ drive });
    const end = now() + LIMIT;
    for (const stage of stages) await m.wait(stage, Math.max(end - now(), 0));
    let rest = m.text();
    for (const stage of stages) {
      const found = rest.search(stage);
      expect(found, `${stage} out of order`).toBeGreaterThanOrEqual(0);
      rest = rest.slice(found + 1);
    }
    return m.errors();
  }

  test('comes to the login', async () => {
    expect(await boot(STAGES)).toBe('');
  }, whole(1));

  // boot0 prints the copy it came from, out of the media byte of the header.
  test('starts from the second boot0', async () => {
    expect(await boot([...STAGES.slice(0, 2), /Succeed\(index=1\)/, ...STAGES.slice(3, 5)], COPIES[0])).toContain('offset 0x2000: bad checksum');
  }, whole(1));

  test('reboots from Linux through SYSTEM_RESET of OP-TEE', async () => {
    const drive = withScript(AREA!, REBOOT_ONCE);
    // The kernel's own watchdog driver could restart too. Without that watchdog only OP-TEE's way is left.
    const m = start({ drive, extra: ['-action', 'watchdog=none'] });
    await m.wait(/login:/, LIMIT);
    await m.wait(/login:[^]*Restarting system/, 120);
    await m.wait(/Restarting system[^]*HELLO! BOOT0 is starting/, 60);
    expect(m.text()).not.toContain('recovering journal');
    await m.wait(/Restarting system[^]*OP-TEE version[^]*login:/, LIMIT);
  }, whole(2));
});

// The published loader and U-Boot with the stock kernel, tree and logo. With an
// area of build.sh --optee, OP-TEE has to run and to answer PSCI: QEMU does that
// only for a loader with the mark "ad5m-qemu-fw".
describe.skipIf(!DISK || !OWN_AREA)('our boot chain', () => {
  const optee = OWN_AREA !== undefined && !readFileSync(join(OWN_AREA, 'boot-area.bin')).includes('ad5m-qemu-fw');
  const loader = `emulator loader\\nstarting ${optee ? 'OP-TEE\\n[^]*OP-TEE version[^]*U-Boot 2018' : 'U-Boot'}`;
  const PROMPT = /stop autoboot: .*\n[^]*=> /;
  const LOGIN = /Starting kernel[^]*login:/;

  test('shows bootlogo.bmp, starts both cores and comes to the login without a kernel BUG', async () => {
    const { dir, drive } = withArea(OWN_AREA!);
    const [bmp] = fromImage(DISK!, dir, 'bootlogo.bmp');
    const logo = decodePng(await new Bun.Image(readFileSync(bmp!)).png().bytes());
    expect([logo.width, logo.height]).toEqual([W, H]);
    const m = start({ drive, machine: `twin=${dir}/twin`, keys: true });
    // The kernel follows the logo at once: look at the prompt.
    await m.type('x');
    await m.wait(new RegExp(loader), LIMIT);
    await m.wait(PROMPT, LIMIT);
    // Not screendump: the QEMU of a release is built without it.
    const twin = await Twin.open(join(dir, 'twin'), 10, mustRun(m.qemu));
    const shown = (): boolean => {
      const at = twin.head.off_fb;
      for (let i = 0; i < W * H; i++) for (let c = 0; c < 3; c++) if (twin.bytes[at + 4 * i + 2 - c] !== logo.rgb[3 * i + c]) return false;
      return true;
    };
    await until('logo', shown, LIMIT, 0.1);
    await m.type('boot\r');
    await m.wait(/Booting using the fdt blob at 0x4486/, LIMIT);
    await m.wait(LOGIN, LIMIT);
    expect(m.text()).not.toMatch(/BUG:|cannot set|failed to come online/);
    // QEMU says that it waits for the keys.
    expect(m.errors()).toMatch(/^(.*waiting for connection.*\n)?$/);
  }, whole(3));

  // The keys come before the first instruction. The vendor's code waited for two more after an s.
  for (const [name, key] of [['Enter', '\r'], ['the letter s', 's']] as const) {
    test(`stops at the prompt after ${name}, and goes on by hand`, async () => {
      const { drive } = withArea(OWN_AREA!);
      const m = start({ drive, keys: true });
      await m.type(key);
      await m.wait(PROMPT, LIMIT);
      expect(m.text()).not.toContain('Starting kernel');
      await m.type('printenv bootdelay\r');
      await m.wait(/\nbootdelay=3/, 60);
      await m.type('boot\r');
      await m.wait(LOGIN, LIMIT);
    }, whole(2));
  }

  test('starts again after a reboot', async () => {
    const drive = withScript(OWN_AREA!, REBOOT_ONCE);
    const m = start({ drive, extra: ['-action', 'watchdog=none'] });
    await m.wait(/login:[^]*Restarting system/, LIMIT);
    await m.wait(new RegExp(`Restarting system[^]*${loader}[^]*login:`), LIMIT);
  }, whole(2));

  test('starts again after the watchdog', async () => {
    const drive = withScript(OWN_AREA!, WATCHDOG_ONCE);
    const m = start({ drive });
    await m.wait(/login:[^]*WATCHDOG/, LIMIT);
    await m.wait(new RegExp(`WATCHDOG[^]*${loader}[^]*login:`), LIMIT);
  }, whole(2));

  // OP-TEE has no SYSTEM_OFF, as on the printer: the call returns.
  test('powers off: QEMU ends, or stays with OP-TEE', async () => {
    const drive = withScript(OWN_AREA!, POWER_OFF);
    const m = start({ drive });
    await m.wait(/login:[^]*Power down/, LIMIT);
    if (optee) {
      await Bun.sleep(3000);
      expect(m.running).toBe(true);
      expect(m.text()).not.toContain('Kernel panic');
    } else {
      expect(await within('end of QEMU', m.qemu.exited, 30)).toBe(0);
    }
  }, whole(1));
});
