// Gate G3: both stock MCU images on the emulated N32G455.
//
// Usage: bun tests/mcu/test-mcu.ts [-j JOBS] [-v] [options] [CASE ...]
//   -j N           cases in parallel, default 4
//   -v             show where in the code a case failed
//   --idle-skip    skip idle loops
//   --burst-us N   bundle timer ticks
//   --no-icount    follow wall time
//
// Every case starts its own QEMU on unix sockets and has its own time limit.
// The inputs are in machine.ts. Without the dump of the factory's boot loader
// the factory_* cases are skipped.
// SPDX-License-Identifier: GPL-2.0-or-later

import { numberFrom, parse, run, UsageError } from '../../tools/image/args.ts';
import { QEMU } from '../lib/paths.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { now, TimeoutError } from '../lib/wait.ts';
import { burst, type Case, FIRMWARE } from './firmware.ts';
import { IAP_CASES } from './iap.ts';
import { DICTIONARY, EBOARD, EBOARD_BIN, FACTORY_IAP, IAP, IDLE_SKIP, MAINBOARD, missing, ownIap, pool, settings } from './machine.ts';
import { ROM } from './rom.ts';
import { TICKS } from './ticks.ts';

const CASES: Record<string, Case> = { ...IAP_CASES, ...FIRMWARE, ...ROM, ...TICKS };

/** Runs a case and prints its line. True if it passed. */
async function passes(name: string, verbose: boolean): Promise<boolean> {
  const { start, body } = CASES[name]!;
  const began = now();
  const dir = temporary('mcu');
  let ok = false;
  let note: string;
  try {
    const m = await start(dir);
    try {
      note = await body(m, dir);
    } catch (e) {
      if (e instanceof TimeoutError) console.log(`${name} at its limit:\n${await m.story()}`);
      throw e;
    } finally {
      await m.close();
    }
    ok = true;
  } catch (e) {
    const known = e instanceof Error;
    note = known && verbose ? String(e.stack) : known ? `${e.constructor.name}: ${e.message}` : String(e);
  } finally {
    discard(dir);
  }
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} (${(now() - began).toFixed(1)} s): ${note}`);
  return ok;
}

await run(`usage: bun tests/mcu/test-mcu.ts [-j N] [-v] [--idle-skip] [--burst-us N] [--no-icount] [CASE ...]\ncases: ${Object.keys(CASES).join(', ')}`, async (args) => {
  const { values: opts, positionals } = parse({
    args, allowPositionals: true,
    options: { j: { type: 'string', short: 'j', default: '4' }, v: { type: 'boolean', short: 'v' }, 'idle-skip': { type: 'boolean' }, 'burst-us': { type: 'string' }, 'no-icount': { type: 'boolean' } },
  });
  const jobs = numberFrom(opts.j);
  if (opts['no-icount']) settings.icount = [];
  if (opts['idle-skip']) settings.extra.push(...IDLE_SKIP);
  if (opts['burst-us'] !== undefined) settings.extra.push(...burst(numberFrom(opts['burst-us'])));
  const unknown = positionals.filter((name) => !Object.hasOwn(CASES, name));
  if (unknown.length) throw new UsageError(`unknown case: ${unknown.join(', ')}`);
  let names = positionals.length ? positionals : Object.keys(CASES);
  await ownIap();
  if (missing(FACTORY_IAP)) {
    for (const name of names.filter((n) => n.startsWith('factory_'))) console.log(`skip ${name}: no factory bootloader at ${FACTORY_IAP}`);
    names = names.filter((n) => !n.startsWith('factory_'));
  }
  const absent = missing(QEMU, MAINBOARD, EBOARD, EBOARD_BIN, DICTIONARY, IAP);
  if (absent) {
    console.error(`missing input: ${absent}`);
    return 2;
  }
  const began = now();
  const passed = (await pool(jobs, names, (name) => passes(name, opts.v ?? false))).filter(Boolean).length;
  console.log(`${passed}/${names.length} passed in ${(now() - began).toFixed(1)} s`);
  return passed === names.length ? 0 : 1;
});
