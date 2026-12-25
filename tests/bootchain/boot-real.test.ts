// Checks for the publishable boot path (tools/bootchain/own) matching the real
// printer's start: order, waits, console text, environment, and live FDT.
//
// Needs AD5M_QEMU, AD5M_DISK and AD5M_OWN_AREA. Skips when unset.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start, stop } from '../lib/child.ts';
import { Qmp } from '../lib/qmp.ts';
import { until } from '../lib/wait.ts';

const QEMU = process.env['AD5M_QEMU'] ?? '';
const DISK = process.env['AD5M_DISK'] ?? '';
const AREA = process.env['AD5M_OWN_AREA'] ?? '';
const READY = Boolean(QEMU && DISK && AREA && existsSync(QEMU) && existsSync(DISK) && existsSync(AREA));

interface LayoutPart {
  name: string;
  file: string;
  file_offset: number;
  sector: number;
  size: number;
}

/** Copies DISK sparsely and writes the boot area parts from AREA/layout.json. */
function makeBootDisk(disk: string, area: string, outPath: string): void {
  copyFileSync(disk, outPath);
  const layout = JSON.parse(readFileSync(join(area, 'layout.json'), 'utf8')) as LayoutPart[];
  const fd = openSync(outPath, 'r+');
  try {
    for (const part of layout) {
      const data = readFileSync(join(area, part.file)).subarray(part.file_offset, part.file_offset + part.size);
      writeSync(fd, data, 0, data.length, part.sector * 512);
    }
  } finally {
    closeSync(fd);
  }
}

/** Boots until `Starting kernel` and returns console text and decompiled live FDT. */
async function bootToKernel(work: string, diskPath: string): Promise<{ console: string; fdt: string }> {
  const conPath = join(work, 'console.log');
  const qmpPath = join(work, 'qmp');
  const fdtPath = join(work, 'fdt.dtb');
  const child = start([
    QEMU,
    '-M', 'ad5m,emmc=hs200',
    '-global', 't113-smhc.timing=on',
    '-icount', 'shift=0,sleep=off',
    '-display', 'none',
    '-nic', 'none',
    '-serial', `file:${conPath}`,
    '-qmp', `unix:${qmpPath},server=on,wait=off`,
    '-drive', `file=${diskPath},if=sd,format=raw,index=0,snapshot=on`,
  ]);
  const checkAlive = () => { if (child.exitCode !== null) throw new Error(`QEMU exited with ${child.exitCode}`); };
  try {
    await until('Starting kernel', () => {
      checkAlive();
      if (!existsSync(conPath)) return null;
      const text = readFileSync(conPath, 'utf8');
      return text.includes('Starting kernel') ? text : null;
    }, 60, 0.1);
    const qmp = await Qmp.open(qmpPath, 15, checkAlive);
    try {
      await qmp.call('stop');
      await qmp.call('pmemsave', { val: 0x44864e70, size: 0x14000, filename: fdtPath });
      await qmp.call('quit');
    } finally {
      qmp.close();
    }
    const dtc = Bun.spawnSync(['dtc', '-q', '-I', 'dtb', '-O', 'dts', fdtPath]);
    if (dtc.exitCode !== 0) throw new Error(`dtc failed: ${dtc.stderr.toString()}`);
    return { console: readFileSync(conPath, 'utf8'), fdt: dtc.stdout.toString() };
  } finally {
    await stop(child, 10);
  }
}

describe.skipIf(!READY)('boot-real', () => {
  let work = '';
  let consoleText = '';
  let fdtText = '';

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'ad5m-boot-real-'));
    const diskPath = join(work, 'disk.img');
    makeBootDisk(DISK, AREA, diskPath);
    const res = await bootToKernel(work, diskPath);
    consoleText = res.console;
    fdtText = res.fdt;
  }, 90_000);

  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  test('B1: LCD opens before Loading Environment (logo visible during bootdelay)', () => {
    const lcd = consoleText.indexOf('LCD open finish');
    const env = consoleText.indexOf('Loading Environment from SUNXI_FLASH');
    expect(lcd).toBeGreaterThan(-1);
    expect(env).toBeGreaterThan(-1);
    expect(lcd).toBeLessThan(env);
  });

  test('B2: OP-TEE sets secureos_exist=1 so U-Boot uses GIC sec monitor mode', () => {
    expect(consoleText).toContain('gic: sec monitor mode');
    expect(consoleText).not.toContain('gic: normal mode');
  });

  test('B3: kernel cmdline carries stock earlycon address 0x05000000', () => {
    expect(fdtText).toContain('earlycon=uart8250,mmio32,0x05000000');
  });

  test('B4: USB burn probe prints stock lines and waits ~800 ms', () => {
    expect(consoleText).toContain('usb burn from boot');
    expect(consoleText).toContain('do_burn_from_boot usb : no usb exist');
    const prep = /\[(\d+\.\d+)\]usb prepare ok/.exec(consoleText);
    const over = /\[(\d+\.\d+)\]overtime/.exec(consoleText);
    expect(prep).not.toBeNull();
    expect(over).not.toBeNull();
    const dt = Number(over![1]) - Number(prep![1]);
    expect(dt).toBeGreaterThanOrEqual(0.79);
    expect(dt).toBeLessThanOrEqual(0.86);
  });

  test('B5: U-Boot eMMC uses 4-bit 25 MHz HSSDR52/SDR25 without SD-probe RTO spam', () => {
    expect(consoleText).toContain('Best spd md: 1-HSSDR52/SDR25, freq: 1-25000000, Bus width: 4');
    expect(consoleText).not.toContain('smc 0 err, cmd 8');
    expect(consoleText).not.toContain('smc 0 err, cmd 55');
  });

  test('B6: CCU starts at 24 MHz hardware reset in full boot and loader programs 1008 MHz PLLs', async () => {
    const qmpPath = join(work, 'qmp-b6');
    const diskPath = join(work, 'disk.img');
    const child = start([
      QEMU,
      '-M', 'ad5m,emmc=hs200',
      '-S',
      '-display', 'none',
      '-nic', 'none',
      '-serial', 'none',
      '-qmp', `unix:${qmpPath},server=on,wait=off`,
      '-drive', `file=${diskPath},if=sd,format=raw,index=0,snapshot=on`,
    ]);
    try {
      const qmp = await Qmp.open(qmpPath, 15, () => {
        if (child.exitCode !== null) throw new Error(`QEMU exited with ${child.exitCode}`);
      });
      try {
        const ccuPath = join(work, 'ccu.bin');
        await qmp.call('pmemsave', { val: 0x02001000, size: 0x600, filename: ccuPath });
        const buf = readFileSync(ccuPath);
        expect(buf.readUInt32LE(0x000)).toBe(0x00001000);
        expect(buf.readUInt32LE(0x500)).toBe(0x00000001);
        await qmp.call('quit');
      } finally {
        qmp.close();
      }
    } finally {
      await stop(child, 10);
    }
    expect(consoleText).toContain('CPU=1008 MHz,PLL6=600 Mhz,AHB=200 Mhz, APB1=100Mhz  MBus=300Mhz');
  }, 30_000);

  test('B7: boot logo buffer sits at stock address 0x448ee000 in FDT and cmdline', () => {
    expect(fdtText).toContain('/memreserve/\t0x00000000448ee000 0x0000000000177000;');
    expect(fdtText).toContain('disp_reserve=1536000,0x448ee000');
    expect(fdtText).toContain('boot_fb0 = "448ee000,320,1e0,20,c80,0,0,320,1e0"');
  });

  test('B8: environment includes non-personal stock variables', () => {
    const envBuf = readFileSync(join(AREA, 'env.bin'));
    const entries = new Set(envBuf.subarray(4).toString('latin1').split('\0').filter(Boolean));
    for (const line of [
      'nand_root=ubi0_5',
      'mtd_name=sys',
      'rootfstype=ubifs,rw',
      'keybox_list=widevine,ec_key,ec_cert1,ec_cert2,ec_cert3,rsa_key,rsa_cert1,rsa_cert2,rsa_cert3',
      'boot_normal=sunxi_flash read 43000000 boot;bootm 43000000',
      'boot_recovery=sunxi_flash read 43000000 recovery;bootm 43000000',
      'boot_fastboot=fastboot',
    ]) {
      expect(entries.has(line)).toBe(true);
    }
    expect([...entries].some((e) => e.startsWith('setargs_nand='))).toBe(true);
    expect([...entries].some((e) => e.startsWith('setargs_nand_ubi='))).toBe(true);
    // Personal variables stay absent or empty.
    for (const key of ['snum', 'mac', 'wifi_mac', 'bt_mac', 'specialstr']) {
      const found = [...entries].find((e) => e.startsWith(`${key}=`));
      expect(found === undefined || found === `${key}=`).toBe(true);
    }
  });
});
