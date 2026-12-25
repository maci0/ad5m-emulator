// Checks for real reboot behavior: r-wdt 0.5 s delay (with vmstate save/load
// during the wait) and T113-only watchdog reset keeping both N32G455 boards
// running across Linux reboot.
//
// Needs AD5M_QEMU, AD5M_DISK and AD5M_OWN_AREA. Skips when unset.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start, stop } from '../lib/child.ts';
import { Qmp } from '../lib/qmp.ts';
import { until } from '../lib/wait.ts';

const QEMU = process.env['AD5M_QEMU'] ?? '';
const DISK = process.env['AD5M_DISK'] ?? '';
const AREA = process.env['AD5M_OWN_AREA'] ?? '';
const MCU_DIR = process.env['AD5M_MCU_DIR'] ?? '';
const IAP = process.env['AD5M_IAP'] ?? '';
const READY = Boolean(QEMU && DISK && AREA && existsSync(QEMU) && existsSync(DISK) && existsSync(AREA));
const MCUS_READY = Boolean(READY && MCU_DIR && IAP && existsSync(MCU_DIR) && existsSync(IAP));

interface LayoutPart {
  name: string;
  file: string;
  file_offset: number;
  sector: number;
  size: number;
}

function makeBootDisk(disk: string, area: string, outPath: string): void {
  const cp = Bun.spawnSync(['cp', '--reflink=auto', '--sparse=always', disk, outPath]);
  if (cp.exitCode !== 0) copyFileSync(disk, outPath);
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

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function parseTimestampBefore(text: string, marker: string, occurrence: number): number {
  let idx = -1;
  let pos = 0;
  for (let i = 0; i < occurrence; i++) {
    idx = text.indexOf(marker, pos);
    if (idx === -1) throw new Error(`marker "${marker}" #${occurrence} not found`);
    pos = idx + marker.length;
  }
  const lineStart = text.lastIndexOf('\n', idx) + 1;
  const line = text.slice(lineStart, idx + marker.length);
  const m = line.match(/\[\s*([0-9]+\.[0-9]+)\]/);
  if (!m) throw new Error(`no timestamp on line: ${line}`);
  return parseFloat(m[1]!);
}

describe.skipIf(!READY)('reboot-real', () => {
  let work = '';
  let diskPath = '';

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'ad5m-reboot-real-'));
    diskPath = join(work, 'disk.img');
    makeBootDisk(DISK, AREA, diskPath);
  }, 30_000);

  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  test('C2.2: r-wdt waits 0.5 s before resetting on Linux reboot', async () => {
    const sockPath = join(work, 'rwdt-delay.sock');
    const qmpPath = join(work, 'rwdt-delay.qmp');
    const child = start([
      QEMU,
      '-M', 'ad5m,emmc=hs200',
      '-global', 't113-smhc.timing=on',
      '-icount', 'shift=0,sleep=off',
      '-display', 'none',
      '-nic', 'none',
      '-chardev', `socket,id=s3,path=${sockPath},server=on,wait=on`,
      '-serial', 'chardev:s3',
      '-qmp', `unix:${qmpPath},server=on,wait=off`,
      '-drive', `file=${diskPath},if=sd,format=raw,index=0,snapshot=on`,
    ]);
    const checkAlive = () => { if (child.exitCode !== null) throw new Error(`QEMU exited with ${child.exitCode}`); };
    try {
      await until('serial socket', () => { checkAlive(); return existsSync(sockPath) ? true : null; }, 10, 0.05);
      let log = '';
      const sock = createConnection(sockPath);
      sock.on('data', (buf) => { log += buf.toString('latin1'); });

      try {
        await until('U-Boot banner', () => { checkAlive(); return log.includes('U-Boot 2018.05') ? true : null; }, 20, 0.05);
        sock.write('x');
        await until('U-Boot prompt', () => { checkAlive(); return log.includes('=> ') ? true : null; }, 20, 0.05);
        sock.write('setenv init /bin/sh; run bootcmd\n');
        await until('shell prompt', () => { checkAlive(); return log.includes('~ # ') ? true : null; }, 30, 0.05);
        sock.write('reboot -f\n');
        await until('second U-Boot CPU line', () => {
          checkAlive();
          return countOccurrences(log, 'CPU:   Allwinner Family') >= 2 ? true : null;
        }, 30, 0.05);
      } finally {
        sock.destroy();
      }

      const tKernel1 = parseTimestampBefore(log, 'Starting kernel', 1);
      const tRestartRel = parseTimestampBefore(log, 'reboot: Restarting system', 1);
      const tCpu2 = parseTimestampBefore(log, 'CPU:   Allwinner Family', 2);
      // U-Boot prints virtual clock since power-on; kernel timestamps are relative to kernel start.
      const restartAbs = tKernel1 + tRestartRel;
      const delta = tCpu2 - restartAbs;
      expect(delta).toBeGreaterThanOrEqual(0.45);
      expect(delta).toBeLessThanOrEqual(0.85);
    } finally {
      await stop(child, 10);
    }
  }, 60_000);

  test('C2.2: save and load during the 0.5 s r-wdt wait completes the reboot', async () => {
    const sock1 = join(work, 'rwdt-save1.sock');
    const qmp1 = join(work, 'rwdt-save1.qmp');
    const stateFile = join(work, 'rwdt-mid.vmstate');
    const baseArgs = [
      QEMU,
      '-M', 'ad5m,emmc=hs200',
      '-global', 't113-smhc.timing=on',
      '-icount', 'shift=0,sleep=on,align=on',
      '-display', 'none',
      '-nic', 'none',
      '-drive', `file=${diskPath},if=sd,format=raw,index=0,snapshot=on`,
    ];

    const c1 = start([
      ...baseArgs,
      '-chardev', `socket,id=s3,path=${sock1},server=on,wait=on`,
      '-serial', 'chardev:s3',
      '-qmp', `unix:${qmp1},server=on,wait=off`,
    ]);
    const alive1 = () => { if (c1.exitCode !== null) throw new Error(`QEMU 1 exited with ${c1.exitCode}`); };
    try {
      await until('serial1', () => { alive1(); return existsSync(sock1) ? true : null; }, 10, 0.05);
      let log1 = '';
      const s1 = createConnection(sock1);
      s1.on('data', (buf) => { log1 += buf.toString('latin1'); });
      try {
        await until('U-Boot1', () => { alive1(); return log1.includes('U-Boot 2018.05') ? true : null; }, 20, 0.05);
        s1.write('x');
        await until('prompt1', () => { alive1(); return log1.includes('=> ') ? true : null; }, 20, 0.05);
        s1.write('setenv init /bin/sh; run bootcmd\n');
        await until('sh1', () => { alive1(); return log1.includes('~ # ') ? true : null; }, 30, 0.05);
        const q1 = await Qmp.open(qmp1, 10, alive1);
        try {
          s1.write('reboot -f\n');
          await until('Restarting system', () => { alive1(); return log1.includes('reboot: Restarting system') ? true : null; }, 20, 0.01);
          // Give OP-TEE ~100 ms to write r-wdt while still well inside the 500 ms window.
          await new Promise((r) => setTimeout(r, 100));
          await q1.call('stop');
          // Must still be before the second boot!
          expect(countOccurrences(log1, 'ad5m-emulator loader')).toBe(1);
          await q1.call('migrate', { uri: `exec:cat > ${stateFile}` });
          await until('migrate completed', async () => {
            const info = await q1.call('query-migrate') as { status?: string };
            return info.status === 'completed' ? true : null;
          }, 20, 0.05);
          await q1.call('quit');
        } finally {
          q1.close();
        }
      } finally {
        s1.destroy();
      }
    } finally {
      await stop(c1, 10);
    }

    // Load saved state in a fresh QEMU and verify the pending 0.5 s r-wdt fires.
    const con2 = join(work, 'rwdt-load2.log');
    const qmp2 = join(work, 'rwdt-load2.qmp');
    try { unlinkSync(con2); } catch {}
    const c2 = start([
      ...baseArgs,
      '-serial', `file:${con2}`,
      '-qmp', `unix:${qmp2},server=on,wait=off`,
      '-incoming', `exec:cat ${stateFile}`,
    ]);
    const alive2 = () => { if (c2.exitCode !== null) throw new Error(`QEMU 2 exited with ${c2.exitCode}`); };
    try {
      const q2 = await Qmp.open(qmp2, 15, alive2);
      try {
        await until('incoming loaded', async () => {
          const st = await q2.call('query-status') as { status?: string };
          return st.status === 'paused' || st.status === 'prelaunch' ? true : null;
        }, 20, 0.05);
        await q2.call('cont');
        await until('rebooted after load', () => {
          alive2();
          if (!existsSync(con2)) return null;
          const txt = readFileSync(con2, 'utf8');
          return txt.includes('ad5m-emulator loader') && txt.includes('U-Boot 2018.05') ? txt : null;
        }, 30, 0.05);
        await q2.call('quit');
      } finally {
        q2.close();
      }
    } finally {
      await stop(c2, 10);
    }
  }, 60_000);

  test('C2.1: two reboots in a row both reach Linux cleanly', async () => {
    const sockPath = join(work, 'two-reboots.sock');
    const child = start([
      QEMU,
      '-M', 'ad5m,emmc=hs200',
      '-global', 't113-smhc.timing=on',
      '-icount', 'shift=0,sleep=off',
      '-display', 'none',
      '-nic', 'none',
      '-chardev', `socket,id=s3,path=${sockPath},server=on,wait=on`,
      '-serial', 'chardev:s3',
      '-drive', `file=${diskPath},if=sd,format=raw,index=0,snapshot=on`,
    ]);
    const checkAlive = () => { if (child.exitCode !== null) throw new Error(`QEMU exited with ${child.exitCode}`); };
    try {
      await until('serial socket', () => { checkAlive(); return existsSync(sockPath) ? true : null; }, 10, 0.05);
      let log = '';
      const sock = createConnection(sockPath);
      sock.on('data', (buf) => { log += buf.toString('latin1'); });
      try {
        for (let boot = 1; boot <= 3; boot++) {
          await until(`U-Boot #${boot}`, () => { checkAlive(); return countOccurrences(log, 'U-Boot 2018.05') >= boot ? true : null; }, 30, 0.05);
          sock.write('x');
          await until(`prompt #${boot}`, () => { checkAlive(); return countOccurrences(log, '=> ') >= boot ? true : null; }, 20, 0.05);
          sock.write('setenv init /bin/sh; run bootcmd\n');
          await until(`shell #${boot}`, () => { checkAlive(); return countOccurrences(log, '~ # ') >= boot ? true : null; }, 30, 0.05);
          if (boot < 3) {
            sock.write('reboot -f\n');
          }
        }
      } finally {
        sock.destroy();
      }
      expect(countOccurrences(log, 'U-Boot 2018.05')).toBe(3);
      expect(countOccurrences(log, '~ # ')).toBe(3);
    } finally {
      await stop(child, 10);
    }
  }, 90_000);

  test.skipIf(!MCUS_READY)('C2.1: controller state survives Linux reboot and resets on power cycle', async () => {
    const sockPath = join(work, 'mcu-survive.sock');
    const qmpPath = join(work, 'mcu-survive.qmp');
    const mainFw = join(MCU_DIR, 'Mainboard-20230831.bin');
    const eboardFw = join(MCU_DIR, 'Eboard-20231012.hex');
    const machine = `ad5m,emmc=hs200,mainboard-fw=${mainFw},eboard-fw=${eboardFw},eboard-boot=${IAP}`;
    const child = start([
      QEMU,
      '-M', machine,
      '-global', 't113-smhc.timing=on',
      '-icount', 'shift=0,sleep=off',
      '-display', 'none',
      '-nic', 'none',
      '-chardev', `socket,id=s3,path=${sockPath},server=on,wait=on`,
      '-serial', 'chardev:s3',
      '-qmp', `unix:${qmpPath},server=on,wait=off`,
      '-drive', `file=${diskPath},if=sd,format=raw,index=0,snapshot=on`,
    ]);
    const checkAlive = () => { if (child.exitCode !== null) throw new Error(`QEMU exited with ${child.exitCode}`); };
    try {
      await until('serial socket', () => { checkAlive(); return existsSync(sockPath) ? true : null; }, 10, 0.05);
      let log = '';
      const sock = createConnection(sockPath);
      sock.on('data', (buf) => { log += buf.toString('latin1'); });
      const bootToShell = async (n: number) => {
        await until(`U-Boot #${n}`, () => { checkAlive(); return countOccurrences(log, 'U-Boot 2018.05') >= n ? true : null; }, 30, 0.05);
        sock.write('x');
        await until(`prompt #${n}`, () => { checkAlive(); return countOccurrences(log, '=> ') >= n ? true : null; }, 20, 0.05);
        const prevShells = countOccurrences(log, '~ # ');
        sock.write('setenv init /bin/sh; run bootcmd\n');
        await until(`shell #${n}`, () => { checkAlive(); return countOccurrences(log, '~ # ') > prevShells ? true : null; }, 30, 0.05);
      };
      const checkEboardIap = async (tag: string): Promise<boolean> => {
        const done = `DONE_${tag}`;
        sock.write(
          `mount -t devtmpfs d /dev 2>/dev/null; stty -F /dev/ttyS1 115200 raw -echo min 0 time 12; ` +
          `out=$(dd if=/dev/ttyS1 bs=1 count=16 2>/dev/null | tr -cd "A-Za-z."); ` +
          `printf "RES_%s:%s\\nDO""NE_%s\\n" "${tag}" "$out" "${tag}"\n`,
        );
        await until(done, () => { checkAlive(); return log.includes(done) ? true : null; }, 20, 0.05);
        const idx = log.lastIndexOf(`RES_${tag}:`);
        const line = log.slice(idx, log.indexOf('\n', idx));
        return line.includes('Ready.');
      };
      const klipperIdentifyHex = (() => {
        const body = [0x08, 0x10, 0x01, 0x00, 0x28];
        let crc = 0xffff;
        for (const b of body) {
          let d = b ^ (crc & 0xff);
          d ^= (d << 4) & 0xff;
          crc = (((d << 8) | (crc >> 8)) ^ (d >> 4) ^ (d << 3)) & 0xffff;
        }
        const frame = [0x7e, ...body, crc >> 8, crc & 0xff, 0x7e];
        return frame.map((b) => `\\x${b.toString(16).padStart(2, '0')}`).join('');
      })();
      const probeKlipperReplyBytes = async (tty: string, tag: string): Promise<number> => {
        const done = `DONE_${tag}`;
        sock.write(
          `mount -t devtmpfs d /dev 2>/dev/null; mount -t tmpfs t /tmp 2>/dev/null; ` +
          `rm -f /tmp/krep; stty -F ${tty} 230400 raw -echo; ` +
          `cat ${tty} > /tmp/krep & pid=$!; sleep 0.2; ` +
          `printf "${klipperIdentifyHex}" > ${tty}; sleep 0.5; kill $pid 2>/dev/null; wait $pid 2>/dev/null; ` +
          `n=$(wc -c < /tmp/krep); printf "KREP_%s:%s\\nDO""NE_%s\\n" "${tag}" "$n" "${tag}"\n`,
        );
        await until(done, () => { checkAlive(); return log.includes(done) ? true : null; }, 20, 0.05);
        const idx = log.lastIndexOf(`KREP_${tag}:`);
        const line = log.slice(idx, log.indexOf('\n', idx));
        return parseInt(line.split(':')[1]!.trim(), 10);
      };

      try {
        const qmp = await Qmp.open(qmpPath, 10, checkAlive);
        const qomGet = async (path: string, prop: string): Promise<number> =>
          await qmp.call('qom-get', { path, property: prop }) as number;
        try {
          // Boot 1: eboard starts in IAP bootloader and broadcasts Ready.
          await bootToShell(1);
          expect(await checkEboardIap('BOOT1')).toBe(true);
          expect(await qomGet('/machine/mainboard', 'nrst-edges')).toBe(0);
          // Send 'A' so eboard leaves IAP and starts its Klipper application.
          sock.write('printf "A" > /dev/ttyS1; sleep 0.2; printf "\\n==SENT_A==\\n"\n');
          await until('SENT_A', () => { checkAlive(); return log.includes('\n==SENT_A==') ? true : null; }, 10, 0.05);
          expect(await checkEboardIap('IN_APP')).toBe(false);

          const mainUp1 = await qomGet('/machine/mainboard', 'uptime-ns');
          const ebUp1 = await qomGet('/machine/eboard', 'uptime-ns');
          expect(mainUp1).toBeGreaterThan(0);
          expect(ebUp1).toBeGreaterThan(0);

          // Reboot Linux via r-wdt: both controllers must keep running with 0 NRST edges,
          // and NVIC interrupts must keep firing on both mainboard and eboard.
          sock.write('reboot -f\n');
          await bootToShell(2);
          expect(await checkEboardIap('AFTER_REBOOT')).toBe(false);
          expect(await probeKlipperReplyBytes('/dev/ttyS1', 'EB_REBOOT')).toBeGreaterThanOrEqual(10);
          expect(await probeKlipperReplyBytes('/dev/ttyS5', 'MB_REBOOT')).toBeGreaterThanOrEqual(10);
          const mainUp2 = await qomGet('/machine/mainboard', 'uptime-ns');
          const ebUp2 = await qomGet('/machine/eboard', 'uptime-ns');
          expect(mainUp2).toBeGreaterThan(mainUp1);
          expect(ebUp2).toBeGreaterThan(ebUp1);
          expect(await qomGet('/machine/mainboard', 'nrst-edges')).toBe(0);

          // Driving PG13 (GPIO 205) high must NOT trigger a rising edge (board pull-up kept it high).
          sock.write(
            'mount -t sysfs s /sys 2>/dev/null; echo 205 > /sys/class/gpio/export 2>/dev/null; ' +
            'echo high > /sys/class/gpio/gpio205/direction; printf "\\n==PG13_HIGH==\\n"\n',
          );
          await until('PG13_HIGH', () => { checkAlive(); return log.includes('\n==PG13_HIGH==') ? true : null; }, 10, 0.05);
          expect(await qomGet('/machine/mainboard', 'nrst-edges')).toBe(0);

          // A real low-then-high pulse (as NationsCommand does) must reset mainboard only.
          sock.write(
            'echo 0 > /sys/class/gpio/gpio205/value; sleep 0.1; ' +
            'echo 1 > /sys/class/gpio/gpio205/value; sleep 0.1; printf "\\n==PG13_PULSE==\\n"\n',
          );
          await until('PG13_PULSE', () => { checkAlive(); return log.includes('\n==PG13_PULSE==') ? true : null; }, 10, 0.05);
          expect(await qomGet('/machine/mainboard', 'nrst-edges')).toBe(1);
          const mainUp3 = await qomGet('/machine/mainboard', 'uptime-ns');
          const ebUp3 = await qomGet('/machine/eboard', 'uptime-ns');
          expect(mainUp3).toBeLessThan(mainUp2);
          expect(ebUp3).toBeGreaterThan(ebUp2);

          // Full cold reset (QMP system_reset): both controllers reset, eboard returns to IAP.
          await qmp.call('system_reset');
          await bootToShell(3);
          expect(await checkEboardIap('AFTER_POWER')).toBe(true);
          expect(await qomGet('/machine/mainboard', 'nrst-edges')).toBe(0);
          const mainUp4 = await qomGet('/machine/mainboard', 'uptime-ns');
          const ebUp4 = await qomGet('/machine/eboard', 'uptime-ns');
          expect(mainUp4).toBeLessThan(mainUp2);
          expect(ebUp4).toBeLessThan(ebUp3);
        } finally {
          qmp.close();
        }
      } finally {
        sock.destroy();
      }
    } finally {
      await stop(child, 10);
    }
  }, 120_000);
});
