// A tuning trial of Forge-X from arming to the way back. Run by hand.
//
// DISK is a qcow2 file with Forge-X, as forge.ts leaves it; it is not written.
// SETTINGS is a list as extra-ram:on,cpu:1392,emmc:100 with at least two entries,
// the values those of `t113-profilectl list`; HS52 is hs52 with emmc=hs200 and 50
// with emmc=legacy. The steps are those of Recovery (overclocking_profiles.py).
// For every setting but the last: arm, start, verify, test, accept, start; the ones
// accepted before stay. Then arm the last, cut the power in its trial start, and
// find the others again; discard, restore stock, start. MACHINE are more options of
// the machine, for example emmc=hs200.
// SPDX-License-Identifier: GPL-2.0-or-later

import { join, resolve } from 'node:path';
import { run, UsageError } from '../../tools/image/args.ts';
import { now } from '../lib/wait.ts';
import { newDirectory } from '../usb/files.ts';
import { onTop, type Session, session } from './session.ts';

type Snapshot = Record<string, string>;

const SEEN = [
  'cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq',
  "grep -E 'clock:|timing|voltage' /sys/kernel/debug/mmc0/ios",
  'cat /sys/class/thermal/thermal_zone*/temp',
  'head -1 /proc/meminfo',
];
const KEYS = [
  'boot_state', 'hardware', 'family', 'candidate_present', 'candidate_phase', 'candidate_cpu_hz', 'candidate_emmc_mhz', 'confirmed_cpu_hz', 'confirmed_emmc_mhz',
  'confirmed_extra_ram', 'loaded_cpu_profile', 'loaded_emmc_mhz', 'loaded_extra_ram', 'runtime_cpu_hz', 'runtime_cpu_limit_hz', 'runtime_emmc_hz',
  'runtime_timing', 'runtime_voltage',
];
const began = now();
const passed = (s: Session): string => `${s.printer.now().toFixed(0)} s, host ${(now() - began).toFixed(0)} s`;

async function tell(s: Session, what: string): Promise<Snapshot> {
  const { status, text } = await s.tool('snapshot');
  if (status) throw new Error(`snapshot: ${text}`);
  const found: Snapshot = Object.fromEntries(text.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  console.log(`\n== ${what}, ${passed(s)}`);
  console.log(KEYS.filter((k) => k in found).map((k) => `${k}=${found[k]}`).join(' '));
  for (const command of SEEN) console.log(`  ${(await s.sh(command)).text.split('\n').join('; ')}`);
  return found;
}

async function apply(s: Session, args: string): Promise<void> {
  const { status, text } = await s.tool(`--apply ${args}`, 400);
  console.log(`$ ${args}: ${status}\n${text}`);
  if (status) throw new Error(args);
}

/** From switching on until the services have come up. */
async function start(s: Session): Promise<void> {
  await s.login();
  await s.printer.sleep(30);
}

async function restart(s: Session): Promise<void> {
  await s.sh('sync');
  await s.reset();
  await start(s);
}

function expect(found: Snapshot, wanted: Snapshot): void {
  for (const [key, value] of Object.entries(wanted)) if (found[key] !== value) throw new Error(`${key} is ${found[key]}, not ${value}`);
}

/** What the snapshot says once a setting is accepted. */
const confirmed: Record<string, (value: string) => [key: string, value: string]> = {
  cpu: (value) => ['confirmed_cpu_hz', `${value}000000`],
  emmc: (value) => ['confirmed_emmc_mhz', value === 'hs52' || value === 'ddr52' ? '50' : value],
  'extra-ram': (value) => ['confirmed_extra_ram', value],
};

async function trial(s: Session, settings: readonly (readonly [axis: string, value: string])[]): Promise<void> {
  await start(s);
  await apply(s, 'migrate-state /data/.t113-profilectl');
  for (const question of ['detect', 'status', 'doctor']) console.log(`$ ${question}: ${(await s.tool(question)).text}`);
  const stock = await tell(s, 'stock');
  expect(stock, { boot_state: 'clean-stock', candidate_present: 'no' });
  const kept: Snapshot = {};
  for (const [axis, value] of settings.slice(0, -1)) {
    await apply(s, `test ${axis} ${value}`);
    expect(await tell(s, `${axis} ${value} armed`), { candidate_present: 'yes' });
    await restart(s);
    await tell(s, 'trial start');
    await apply(s, 'verify');
    const [key, wanted] = confirmed[axis]!(value);
    if (axis === 'cpu') await s.testCpu(wanted);
    if (axis === 'emmc') await s.testEmmc();
    await apply(s, 'enable');
    await restart(s);
    kept[key] = wanted;
    expect(await tell(s, 'accepted'), { candidate_present: 'no', ...kept });
  }
  const last = settings.at(-1)!.join(' ');
  await apply(s, `test ${last}`);
  await restart(s);
  await tell(s, `${last}, trial start`);
  await s.reset();
  await start(s);
  expect(await tell(s, 'after the power cut'), { candidate_present: 'yes', ...kept });
  await apply(s, 'cancel');
  await apply(s, 'rollback');
  await restart(s);
  const same = Object.fromEntries(Object.keys(kept).map((key) => [key, stock[key]!]));
  expect(await tell(s, 'stock again'), { boot_state: 'clean-stock', candidate_present: 'no', ...same });
  console.log(`passed, ${passed(s)}`);
}

await run('usage: bun tests/tuning/trial.ts DISK WORK_DIR SETTINGS [MACHINE [QEMU_ARGS...]]', async ([disk, dir, list = '', machine, ...args]) => {
  const settings = list.split(',').map((entry) => entry.split(':') as [string, string]);
  if (!disk || !dir || settings.length < 2 || settings.some(([axis, value]) => !(axis in confirmed) || !value)) throw new UsageError('DISK, WORK_DIR and two or more settings');
  const work = newDirectory(dir);
  onTop(resolve(disk), 'qcow2', join(work, 'disk.qcow2'));
  await session(work, machine, args, (s) => trial(s, settings));
  return 0;
});
