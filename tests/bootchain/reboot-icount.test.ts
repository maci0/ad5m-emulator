// Deterministic icount checks for T113-only watchdog reboot with all four CPUs
// (2x Cortex-A7 + mainboard and eboard N32G455):
//   1. Order and repeatability across a watchdog reboot (tb-size=64 vs tb-size=1).
//   2. Save during the 0.5 s watchdog wait, load and compare against uninterrupted run.
//   3. Save just after the watchdog reset, load and compare against uninterrupted run.
//
// Needs AD5M_QEMU, AD5M_MCU_DIR and AD5M_IAP. Skips when unset.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start, stop } from '../lib/child.ts';
import { Qmp } from '../lib/qmp.ts';
import { until } from '../lib/wait.ts';

const QEMU = process.env['AD5M_QEMU'] ?? '';
const MCU_DIR = process.env['AD5M_MCU_DIR'] ?? '';
const IAP = process.env['AD5M_IAP'] ?? '';
const READY = Boolean(QEMU && MCU_DIR && IAP && existsSync(QEMU) && existsSync(MCU_DIR) && existsSync(IAP));

// 43-word ARMv7-A guest loaded by -kernel at 0x40010000:
//   Boot 1 (DRAM[0x42000000] == 0): sets flag=1, prints "1<CNTVCT>\n" on UART3,
//   arms T113 WDT (0x020500a0, CFG=1, MODE=1 -> 0.5 s), then loops in WFI.
//   Boot 2 (DRAM[0x42000000] != 0): prints "2<CNTVCT>\n", spins 0x00800000
//   iterations, prints "3<CNTVCT>\n", then loops in WFI.
const WDT_GUEST_WORDS = [
  0xe59f4098, 0xe3a05442, 0xe59f6094, 0xe5950000,
  0xe3500000, 0x1a000009, 0xe3a00001, 0xe5850000,
  0xe3a00031, 0xe5840000, 0xeb00000f, 0xe59f0074,
  0xe5860014, 0xe5860018, 0xe320f003, 0xeafffffd,
  0xe3a00032, 0xe5840000, 0xeb000007, 0xe3a01502,
  0xe2511001, 0x1afffffd, 0xe3a00033, 0xe5840000,
  0xeb000001, 0xe320f003, 0xeafffffd, 0xec510f1e,
  0xe3a02008, 0xe1a03e20, 0xe353000a, 0xb2833030,
  0xa2833057, 0xe5843000, 0xe1a00200, 0xe2522001,
  0x1afffff7, 0xe3a0300a, 0xe5843000, 0xe12fff1e,
  0x02500c00, 0x020500a0, 0x16aa0001,
];

function guestBytes(): Uint8Array {
  const buf = new Uint8Array(WDT_GUEST_WORDS.length * 4);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < WDT_GUEST_WORDS.length; i++) {
    view.setUint32(i * 4, WDT_GUEST_WORDS[i]!, true);
  }
  return buf;
}

function readText(path: string): string {
  return existsSync(path) ? readFileSync(path, 'latin1') : '';
}

function linesOf(text: string): string[] {
  return text.split('\n').filter((l) => l.length > 0);
}

describe.skipIf(!READY)('reboot-icount', () => {
  let work = '';
  let kernelPath = '';
  let machineArg = '';

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'ad5m-reboot-icount-'));
    kernelPath = join(work, 'wdt-guest.bin');
    writeFileSync(kernelPath, guestBytes());
    const mainFw = join(MCU_DIR, 'Mainboard-20230831.bin');
    const eboardFw = join(MCU_DIR, 'Eboard-20231012.hex');
    machineArg = `ad5m,mainboard-fw=${mainFw},eboard-fw=${eboardFw},eboard-boot=${IAP}`;
  });

  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  function baseArgs(outPath: string, qmpPath: string, extra: string[] = []): string[] {
    return [
      QEMU,
      '-M', machineArg,
      '-kernel', kernelPath,
      '-icount', 'shift=0,sleep=on,catchup=on',
      '-display', 'none',
      '-monitor', 'none',
      '-nic', 'none',
      '-serial', `file:${outPath}`,
      '-qmp', `unix:${qmpPath},server=on,wait=off`,
      ...extra,
    ];
  }

  async function runWhole(name: string, extra: string[] = []) {
    const outPath = join(work, `${name}.out`);
    const qmpPath = join(work, `${name}.qmp`);
    const child = start(baseArgs(outPath, qmpPath, extra));
    const alive = () => { if (child.exitCode !== null) throw new Error(`QEMU ${name} exited ${child.exitCode}`); };
    try {
      const qmp = await Qmp.open(qmpPath, 10, alive);
      try {
        await until(`${name} 3 lines`, () => {
          alive();
          return linesOf(readText(outPath)).length >= 3 ? true : null;
        }, 30, 0.02);
        await qmp.call('stop');
        const mainUp = await qmp.call('qom-get', { path: '/machine/mainboard', property: 'uptime-ns' }) as number;
        const ebUp = await qmp.call('qom-get', { path: '/machine/eboard', property: 'uptime-ns' }) as number;
        const nrstEdges = await qmp.call('qom-get', { path: '/machine/mainboard', property: 'nrst-edges' }) as number;
        await qmp.call('quit');
        return { text: readText(outPath), lines: linesOf(readText(outPath)), mainUp, ebUp, nrstEdges };
      } finally {
        qmp.close();
      }
    } finally {
      await stop(child, 10);
    }
  }

  test('order and repeatability across watchdog reboot (tb-size=64 vs tb-size=1)', async () => {
    const r64 = await runWhole('repeat-64', ['-accel', 'tcg,tb-size=64']);
    const r1 = await runWhole('repeat-1', ['-accel', 'tcg,tb-size=1']);

    expect(r64.lines.length).toBe(3);
    expect(r64.lines[0]!.startsWith('1')).toBe(true);
    expect(r64.lines[1]!.startsWith('2')).toBe(true);
    expect(r64.lines[2]!.startsWith('3')).toBe(true);

    // Exact same CNTVCT timestamps across both runs despite different TB cache sizes.
    expect(r1.text).toBe(r64.text);

    // Watchdog waited ~0.5 s (12,000,000 ticks at 24 MHz).
    const t1 = parseInt(r64.lines[0]!.slice(1), 16);
    const t2 = parseInt(r64.lines[1]!.slice(1), 16);
    const dt = (t2 - t1) >>> 0;
    expect(dt).toBeGreaterThanOrEqual(11_500_000);
    expect(dt).toBeLessThanOrEqual(13_000_000);

    // Both N32G455 boards kept running across the watchdog reboot with 0 NRST edges.
    expect(r64.mainUp).toBeGreaterThan(500_000_000);
    expect(r64.ebUp).toBeGreaterThan(500_000_000);
    expect(r64.nrstEdges).toBe(0);
    expect(r1.nrstEdges).toBe(0);
  }, 60_000);

  test('save during 0.5 s wait and save just after reset match uninterrupted run', async () => {
    const ref = await runWhole('save-ref');

    // 1. Save during the 0.5 s watchdog wait (after line 1, before line 2).
    const midOut1 = join(work, 'mid-1.out');
    const midQmp1 = join(work, 'mid-1.qmp');
    const midState = join(work, 'mid.vmstate');
    const c1 = start(baseArgs(midOut1, midQmp1));
    const alive1 = () => { if (c1.exitCode !== null) throw new Error(`mid-1 exited ${c1.exitCode}`); };
    try {
      const q1 = await Qmp.open(midQmp1, 10, alive1);
      try {
        await until('line 1', () => {
          alive1();
          return linesOf(readText(midOut1)).length >= 1 ? true : null;
        }, 20, 0.005);
        await q1.call('stop');
        expect(linesOf(readText(midOut1)).length).toBe(1);
        await q1.call('migrate', { uri: `file:${midState}` });
        await until('mid migrate done', async () => {
          const info = await q1.call('query-migrate') as { status?: string };
          return info.status === 'completed' ? true : null;
        }, 20, 0.02);
        await q1.call('quit');
      } finally {
        q1.close();
      }
    } finally {
      await stop(c1, 10);
    }

    const midOut2 = join(work, 'mid-2.out');
    const midQmp2 = join(work, 'mid-2.qmp');
    const c2 = start(baseArgs(midOut2, midQmp2, ['-incoming', `file:${midState}`]));
    const alive2 = () => { if (c2.exitCode !== null) throw new Error(`mid-2 exited ${c2.exitCode}`); };
    try {
      const q2 = await Qmp.open(midQmp2, 10, alive2);
      try {
        await until('mid loaded', async () => {
          const st = await q2.call('query-status') as { status?: string };
          return st.status !== 'inmigrate' ? true : null;
        }, 20, 0.02);
        await q2.call('cont');
        await until('mid lines 2 and 3', () => {
          alive2();
          return linesOf(readText(midOut2)).length >= 2 ? true : null;
        }, 30, 0.02);
        await q2.call('stop');
        const mainUp = await q2.call('qom-get', { path: '/machine/mainboard', property: 'uptime-ns' }) as number;
        const ebUp = await q2.call('qom-get', { path: '/machine/eboard', property: 'uptime-ns' }) as number;
        const nrstEdges = await q2.call('qom-get', { path: '/machine/mainboard', property: 'nrst-edges' }) as number;
        await q2.call('quit');
        expect(linesOf(readText(midOut2))).toEqual(ref.lines.slice(1));
        expect(mainUp).toBeGreaterThan(500_000_000);
        expect(ebUp).toBeGreaterThan(500_000_000);
        expect(nrstEdges).toBe(0);
      } finally {
        q2.close();
      }
    } finally {
      await stop(c2, 10);
    }

    // 2. Save just after the watchdog reset (after line 2, before line 3).
    const postOut1 = join(work, 'post-1.out');
    const postQmp1 = join(work, 'post-1.qmp');
    const postState = join(work, 'post.vmstate');
    const c3 = start(baseArgs(postOut1, postQmp1));
    const alive3 = () => { if (c3.exitCode !== null) throw new Error(`post-1 exited ${c3.exitCode}`); };
    try {
      const q3 = await Qmp.open(postQmp1, 10, alive3);
      try {
        await until('line 2', () => {
          alive3();
          return linesOf(readText(postOut1)).length >= 2 ? true : null;
        }, 30, 0.002);
        await q3.call('stop');
        expect(linesOf(readText(postOut1)).length).toBe(2);
        await q3.call('migrate', { uri: `file:${postState}` });
        await until('post migrate done', async () => {
          const info = await q3.call('query-migrate') as { status?: string };
          return info.status === 'completed' ? true : null;
        }, 20, 0.02);
        await q3.call('quit');
      } finally {
        q3.close();
      }
    } finally {
      await stop(c3, 10);
    }

    const postOut2 = join(work, 'post-2.out');
    const postQmp2 = join(work, 'post-2.qmp');
    const c4 = start(baseArgs(postOut2, postQmp2, ['-incoming', `file:${postState}`]));
    const alive4 = () => { if (c4.exitCode !== null) throw new Error(`post-2 exited ${c4.exitCode}`); };
    try {
      const q4 = await Qmp.open(postQmp2, 10, alive4);
      try {
        await until('post loaded', async () => {
          const st = await q4.call('query-status') as { status?: string };
          return st.status !== 'inmigrate' ? true : null;
        }, 20, 0.02);
        await q4.call('cont');
        await until('post line 3', () => {
          alive4();
          return linesOf(readText(postOut2)).length >= 1 ? true : null;
        }, 30, 0.02);
        await q4.call('stop');
        const mainUp = await q4.call('qom-get', { path: '/machine/mainboard', property: 'uptime-ns' }) as number;
        const ebUp = await q4.call('qom-get', { path: '/machine/eboard', property: 'uptime-ns' }) as number;
        const nrstEdges = await q4.call('qom-get', { path: '/machine/mainboard', property: 'nrst-edges' }) as number;
        await q4.call('quit');
        expect(linesOf(readText(postOut2))).toEqual(ref.lines.slice(2));
        expect(mainUp).toBeGreaterThan(500_000_000);
        expect(ebUp).toBeGreaterThan(500_000_000);
        expect(nrstEdges).toBe(0);
      } finally {
        q4.close();
      }
    } finally {
      await stop(c4, 10);
    }
  }, 60_000);
});
