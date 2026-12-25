// What Forge-X's tuning tool and its tests say about the machine. Run by hand.
//
// DIR is what forge.ts left. It is not written: the run gets a disk on top of it
// in DIR-state.
//   ask    the questions that Recovery puts when its page HARDWARE TUNING opens,
//          and what the kernel says; the default
//   clock  the speeds that Forge-X's test of the CPU measures
//   emmc   its whole test of the eMMC
//   page   a picture of the page
// SPDX-License-Identifier: GPL-2.0-or-later

import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { run, UsageError } from '../../tools/image/args.ts';
import { newDirectory } from '../usb/files.ts';
import { onTop, session } from './session.ts';

const KERNEL = [
  'cat /sys/kernel/debug/mmc0/ios',
  "grep -E 'pll-cpux|cpu|pll-periph0|mmc0' /sys/kernel/debug/clk/clk_summary",
  'ls /sys/devices/system/cpu/cpu0/cpufreq',
  'head -3 /proc/meminfo; nproc; cat /proc/cmdline',
  'cat /sys/class/thermal/thermal_zone*/temp',
  "dmesg | grep -i -E 'mmc|regulator|cpufreq|thermal'",
  'which fw_printenv; ls -la /opt/uboot /etc/fw_env.config',
];
const TOOL = ['detect', 'status', 'doctor', 'list cpu', 'list emmc', 'extra-ram-support'];
const PARTS = ['ask', 'clock', 'emmc', 'page'];

await run('usage: bun tests/tuning/state.ts DIR [ask] [clock] [emmc] [page]', async ([dir, ...parts]) => {
  if (!dir || parts.some((part) => !PARTS.includes(part))) throw new UsageError('DIR, then parts');
  const wanted = parts.length ? parts : ['ask'];
  const base = resolve(dir);
  rmSync(`${base}-state`, { recursive: true, force: true });
  const work = newDirectory(`${base}-state`);
  onTop(join(base, 'disk.qcow2'), 'qcow2', join(work, 'disk.qcow2'));
  await session(work, undefined, [], async (s) => {
    const p = s.printer;
    await s.login();
    await p.sleep(60);
    if (wanted.includes('ask')) {
      for (const command of KERNEL) console.log(`$ ${command}\n${(await s.sh(command)).text}`);
      for (const command of TOOL) {
        const { status, text } = await s.tool(command);
        console.log(`$ t113-profilectl ${command}: ${status}\n${text}`);
      }
    }
    if (wanted.includes('clock')) await s.testCpu();
    if (wanted.includes('emmc')) await s.testEmmc();
    if (wanted.includes('page')) {
      await s.sh('touch /opt/config/mod/BOOT_FLAG_SKIP; sync');
      await s.reset();
      await p.sleep(100);
    }
    await p.report('end');
  });
  return 0;
});
