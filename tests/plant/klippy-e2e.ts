// Drives ad5m-boards with the real Klipper host and checks the plant.
//
// The scenarios are in scenarios.ts and safety.ts, the inputs in rig.ts;
// klippy.sh sets them. ICOUNT replaces the budget of a scenario, "off" is
// wall-clock time. home, print and probe are run by guest-motion.ts.
// SPDX-License-Identifier: GPL-2.0-or-later

import { run, UsageError } from '../../tools/image/args.ts';
import { now } from '../lib/wait.ts';
import { Boards } from './rig.ts';
import { CASES, TUNED, tuned } from './safety.ts';
import { BOARDS, MOTION } from './scenarios.ts';

await run('usage: bun tests/plant/klippy-e2e.ts SCENARIO...', async (names) => {
  const homing = names.filter((name) => name in MOTION);
  if (homing.length) throw new UsageError(`${homing.join(' ')}: run by tests/plant/guest-motion.ts`);
  const unknown = names.find((name) => ![BOARDS, CASES, TUNED].some((group) => name in group));
  if (unknown) throw new UsageError(`no scenario ${unknown}`);
  let failed = false;
  for (const name of names) {
    const [shift, scenario] = BOARDS[name] ?? [5, (CASES[name] ?? TUNED[name])!];
    const created = now();
    const r = await Boards.open(name, process.env.ICOUNT ?? `shift=${shift}`, name in TUNED ? tuned : undefined);
    let ok = false;
    try {
      const began = now();
      await r.ready();
      const up = now() - began;
      await scenario(r);
      ok = true;
      console.log(`ok ${name} (ready after ${up.toFixed(1)} s, ${(now() - began).toFixed(0)} s in all, virtual/wall ${(r.now() / (now() - created)).toFixed(2)})`);
    } catch (e) {
      // The next scenario still runs.
      console.log(`FAIL ${name}: ${e instanceof Error ? e.stack : String(e)}`);
      failed = true;
    } finally {
      await r.close(!ok);
    }
  }
  return failed ? 1 : 0;
});
