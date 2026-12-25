// Thermistor faults on the full machine, operated by touch.
//
// CASE is {hotend,bed}-{open,loose}-{target,print}. The fault is set on the idle
// home screen; then a target is set on the temperature tile, or the test print is
// started. FULL_STACK_ARGS are --kernel, --dtb, --disk, --mcus and --iap, see
// tests/soc/full-stack.ts, which runs the machine. OUT gets its files, state.csv
// (one row per virtual second) and the screens 1-fault, 2-after and 3-end.
//
// An open sensor must leave both heaters off. A loose one (reads the air) must
// heat until Klipper stops it. The text on the screens is for the reader to check.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Ad5mFault } from '../../web/src/twin/layout.gen.ts';
import { run, UsageError } from '../../tools/image/args.ts';
import { fullStack, options, touch } from '../soc/full-stack.ts';

type Point = readonly [number, number];
const HEATERS = {
  hotend: { tile: [735, 80], duty: 'duty_hotend', reached: 'temp_hotend', open: Ad5mFault.AD5M_FAULT_THERM_HOTEND_OPEN },
  bed: { tile: [735, 185], duty: 'duty_bed', reached: 'temp_bed', open: Ad5mFault.AD5M_FAULT_THERM_BED_OPEN },
} as const;
const KEYPAD_OK: Point = [250, 398];
/** Files, first file, start. */
const PRINT: readonly Point[] = [[40, 176], [180, 200], [430, 404]];
/** Virtual s, the home screen is up. */
const FAULT_AT = 60;
/** An open sensor is watched for this long. */
const OPEN_S = 60;
/** check_gain_time 200, and more. */
const LOOSE_S = 260;
/** A print heats the bed first. */
const BED_FIRST_S = 160;
const FIELDS = ['temp_hotend', 'temp_bed', 'duty_hotend', 'duty_bed', 'faults'] as const;

await run('usage: bun tests/plant/ui-faults.ts CASE OUT FULL_STACK_ARGS...', async ([name = '', to = '', ...rest]) => {
  const [, heater, kind, how] = /^(hotend|bed)-(open|loose)-(target|print)$/.exec(name) ?? [];
  if (!heater || !to) throw new UsageError('CASE and OUT are needed');
  const { tile, duty, reached, open } = HEATERS[heater as keyof typeof HEATERS];
  const watch = kind === 'open' ? OPEN_S : LOOSE_S + (name === 'hotend-loose-print' ? BED_FIRST_S : 0);
  const out = resolve(to);

  const rows: ({ t: number } & Record<(typeof FIELDS)[number], number>)[] = [];
  const o = { ...options(rest), out, until: FAULT_AT + watch + 40, limit: 1500, query: 5000 };
  const faults = await fullStack(o, async ({ qmp, twin, until }) => {
    const now = (): number => twin.vtime() / 1e9;
    let over = false;
    const log = (async () => {
      while (!over) {
        const at = now();
        if (!rows.length || at >= rows.at(-1)!.t + 1) {
          const s = await twin.state();
          rows.push({ t: at, ...(Object.fromEntries(FIELDS.map((f) => [f, s[f]])) as Record<(typeof FIELDS)[number], number>) });
        }
        await Bun.sleep(20);
      }
    })();
    const wait = (seconds: number): Promise<void> => until(now() + seconds);
    const shot = (label: string) => qmp.call('screendump', { filename: join(out, `${label}.png`), format: 'png' });
    try {
      await until(FAULT_AT);
      if (kind === 'open') await twin.command('FAULT', [open, 1]);
      else await qmp.call('qom-set', { path: '/machine/plant', property: `${heater}-sensor-loose`, value: 0 });
      await wait(6);
      await shot('1-fault');
      for (const [x, y] of how === 'target' ? [tile, KEYPAD_OK] : PRINT) {
        await touch(qmp, x, y, true);
        await wait(0.3);
        await touch(qmp, x, y, false);
        await wait(2);
      }
      const begin = now();
      await wait(3);
      await shot('2-after');
      await until(begin + watch);
      await shot('3-end');
    } finally {
      over = true;
      await log;
    }
  });
  if (faults.length) console.log(`the run: ${faults.join('; ')}`);

  writeFileSync(join(out, 'state.csv'), [['t', ...FIELDS], ...rows.map((r) => Object.values(r))].map((line) => `${line}\n`).join(''));
  const on = rows.filter((r) => r[duty] > 0.01).map((r) => r.t);
  const most = (field: typeof duty | typeof reached): number => Math.max(...rows.map((r) => r[field]));
  console.log(`${name}: ${duty} max ${most(duty).toFixed(2)}, on ${(on.length ? on.at(-1)! - on[0]! : 0).toFixed(0)} s, peak ${most(reached).toFixed(0)} C`);
  const klippy = readFileSync(join(out, 'printer.log'), 'utf8');
  const stopped = klippy.includes('not heating at expected rate');
  assert(klippy.includes("Configured MCU 'eboard'"));
  if (kind === 'open') {
    assert(rows.every((r) => !r.duty_hotend && !r.duty_bed));
    assert(!stopped);
  } else assert(stopped && rows.at(-1)![duty] < 0.01);
  console.log(`ok ${name}`);
  return 0;
});
