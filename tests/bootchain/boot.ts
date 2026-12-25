// Boots a complete eMMC image and shows how far it gets, with times.
//
// Usage: bun tests/bootchain/boot.ts IMAGE OUT_DIR [options] [-- QEMU_ARGS]
//   --area DIR         puts this boot area of tools/bootchain over the image first
//   --kernel DIR       starts uImage and sunxi.dtb from DIR directly, to compare
//   --mcu DIR          adds both controllers with the stock firmware in DIR
//   --seconds N        limit in host seconds, default 60
//   --until REGEX      ends when the console has it, default "login:"
//   --home             ends at the home page
//   --tap              opens the settings page by touch, and ends there
//   --shot REGEX=NAME  a picture when the console has REGEX, again for more
//   --machine PROPS    more machine properties, as KEY=VALUE,...
//
// IMAGE is never written. OUT_DIR gets console.log, qemu.log and the pictures;
// they hold vendor bytes, so keep it in .scratch.
//
// One line per event: host seconds, virtual seconds, instructions in millions (0
// without icount), name. The status is 1 if the end is not reached.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { numberFrom, parse, run, UsageError } from '../../tools/image/args.ts';
import { Ad5mBootStage } from '../../web/src/twin/layout.gen.ts';
import { mustRun } from '../lib/child.ts';
import { Twin } from '../lib/twin.ts';
import { now } from '../lib/wait.ts';
import { controllers, Machine, makeOverlay } from './machine.ts';
import { type Page, pageOf, tap, times } from './screen.ts';

const STAGES: readonly (readonly [string, RegExp])[] = [
  ['boot0', /HELLO! BOOT0 is starting/],
  ['DRAM', /dram size =128/],
  ['package', /Loading boot-pkg Succeed/],
  ['OP-TEE', /OP-TEE version/],
  ['U-Boot', /U-Boot 2018\.05/],
  ['logo', /LCD open finish/],
  ['kernel', /Starting kernel/],
  ['userspace', /Starting syslogd/],
  ['login', /login:/],
  ['ffstartup', /ffstartup-arm version/],
];
const usage = 'usage: bun tests/bootchain/boot.ts IMAGE OUT_DIR [--area DIR] [--kernel DIR] [--mcu DIR] [--seconds N] [--until REGEX | --home | --tap] [--shot REGEX=NAME.png]... [--machine PROPS] [-- QEMU_ARGS]';

function pattern(text: string): RegExp {
  try {
    return new RegExp(text);
  } catch (e) {
    throw new UsageError(String(e));
  }
}

await run(usage, async (args) => {
  const split = args.includes('--') ? args.indexOf('--') : args.length;
  const { values: o, positionals } = parse({
    args: args.slice(0, split), allowPositionals: true,
    options: {
      area: { type: 'string' }, kernel: { type: 'string' }, mcu: { type: 'string' }, seconds: { type: 'string', default: '60' }, until: { type: 'string' },
      home: { type: 'boolean' }, tap: { type: 'boolean' }, shot: { type: 'string', multiple: true, default: [] }, machine: { type: 'string' },
    },
  });
  if (positionals.length !== 2) throw new UsageError('IMAGE and OUT_DIR are needed');
  if ([o.until, o.home, o.tap].filter((goal) => goal !== undefined).length > 1) throw new UsageError('only one of --until, --home and --tap');
  const [image, out] = positionals.map((path) => resolve(path)) as [string, string];
  const seconds = numberFrom(o.seconds);
  const goal = pattern(o.until ?? 'login:');
  let shots = o.shot.map((text) => {
    const at = text.lastIndexOf('=');
    if (at < 0) throw new UsageError(`--shot REGEX=NAME, not ${text}`);
    return { when: pattern(text.slice(0, at)), name: text.slice(at + 1) };
  });

  mkdirSync(out, { recursive: true });
  const region = join(out, 'twin.bin');
  rmSync(region, { force: true });
  if (o.area) makeOverlay(image, o.area, join(out, 'disk.qcow2'));
  const m = Machine.start(out, {
    drive: o.area ? join(out, 'disk.qcow2') : image, format: o.area ? 'qcow2' : 'raw', snapshot: true,
    machine: [`twin=${region}`, o.mcu && controllers(o.mcu), o.machine].filter(Boolean).join(','),
    extra: [...args.slice(split + 1), ...(o.kernel ? ['-kernel', join(o.kernel, 'uImage'), '-dtb', join(o.kernel, 'sunxi.dtb')] : [])],
  });
  try {
    const twin = await Twin.open(region, 20, mustRun(m.qemu));
    const event = async (name: string): Promise<void> => console.log(`${(now() - m.began).toFixed(1).padStart(6)} s ${await times(twin)}  ${name}`);
    const seen = new Set<Page>();
    /** Follows the open page until the one that is wanted. */
    const pages = async (last: Page): Promise<boolean> => {
      const page = pageOf(twin);
      if (page && !seen.has(page)) {
        seen.add(page);
        await event(`page ${page} ${await m.shot(`page-${page}.png`)}`);
        if (o.tap && page === 'home') {
          await tap(twin, 'settings');
          await event('tap on settings');
        }
      }
      return seen.has(last);
    };

    let todo = STAGES;
    let ui = false;
    let ok = false;
    while (!ok && now() - m.began < seconds && m.running) {
      const text = m.text();
      for (const [name] of todo.filter(([, mark]) => mark.test(text))) await event(name);
      todo = todo.filter(([, mark]) => !mark.test(text));
      for (const { name } of shots.filter(({ when }) => when.test(text))) await event(await m.shot(name));
      shots = shots.filter(({ when }) => !when.test(text));
      if (!ui && (await twin.state()).boot_stage >= Ad5mBootStage.AD5M_STAGE_UI) {
        ui = true;
        await event('first UI frame');
      }
      ok = o.home || o.tap ? await pages(o.tap ? 'settings' : 'home') : goal.test(text) && !shots.length;
      if (!ok) await Bun.sleep(200);
    }
    if (!ok && m.running) {
      await event(await m.shot('last.png'));
      for (const cpu of [0, 1]) console.log(`CPU ${cpu}: ${(await m.regs(cpu)).map((r) => r.toString(16).padStart(8, '0')).join(' ')}`);
    } else if (!ok) {
      console.log(`QEMU ended with ${m.qemu.exitCode ?? m.qemu.signalCode}`);
    }
    process.stdout.write(m.errors());
    return ok ? 0 : 1;
  } catch (e) {
    process.stdout.write(m.errors());
    throw e;
  } finally {
    await m.close();
  }
});
