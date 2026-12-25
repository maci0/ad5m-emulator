// A main loop that is late must not make the vCPU thread turn without running
// the guest (patch 0169, macOS). Runs the guest of start.ts twice with
// align=on: as it is, and with a main loop that sleeps 24 ms too long after
// each wait (probe/late.c). The second may take twice the locks, not more.
// Usage: bun scripts/port/late.ts --qemu DIR --work DIR [--fails] [--usual N]
//   --fails  expects the fault: for a QEMU without the patch, on Linux too.
//            There DIR needs a QEMU that is not static: build/native
//   --usual N  the locks of a QEMU with the patch as it is, from its own run.
//            Without the patch QEMU on macOS can turn like that by itself, so
//            its own first run is no measure
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values: v } = parseArgs({ options: { qemu: { type: 'string' }, work: { type: 'string' }, fails: { type: 'boolean', default: false }, usual: { type: 'string' } } });
if (!v.qemu || !v.work) throw new Error('--qemu and --work are needed');
if (v.usual !== undefined && !/^[1-9]\d*$/.test(v.usual)) throw new Error('--usual is a number of locks');
const work = resolve(v.work);
mkdirSync(work, { recursive: true });
const library = join(work, 'late.so');
const cc = Bun.spawnSync(['cc', '-O2', '-Wall', '-shared', '-fPIC', '-pthread', '-o', library, join(import.meta.dir, 'probe/late.c')], { stderr: 'inherit', timeout: 60_000 });
if (!cc.success) throw new Error('late.c does not compile');

/** Locks of the other threads in 2 virtual seconds, or null if they were not over after 40 s. */
async function locks(late: number): Promise<number | null> {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, 'start.ts'), '--qemu', v.qemu!, '--work', join(work, `late-${late}`), '--preload', library,
    '--icount', 'shift=0,sleep=on,align=on', '--until', '2', '--limit', '40'], { env: { ...process.env, LATE_MS: String(late) }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  const [, times, count] = /^late: (\d+) times, locks (\d+)$/m.exec(err) ?? [];
  if (count === undefined) {
    if (err.includes('not done within')) return null;
    throw new Error(`no counts from the library\n${out}${err}`);
  }
  if (code !== 0) throw new Error(`start.ts ended with ${code}\n${out}${err}`);
  if (late > 0 && Number(times) === 0) throw new Error('the main loop was never late: nothing is tested');
  console.log(`main loop ${late} ms late: ${times} times, ${count} locks, ${/^speed: .*/m.exec(out)?.[0]}`);
  return Number(count);
}

const [usual, late] = [await locks(0), await locks(24)];
if (usual === null) throw new Error('2 virtual seconds take more than 40 s without any delay');
const measure = Number(v.usual ?? usual);
const fault = late === null || late > 2 * measure;
console.log(late === null ? 'not done within 40 s with a late main loop' : `${(late / measure).toFixed(2)} times the locks with a late main loop`);
if (fault !== v.fails) throw new Error(v.fails ? 'the fault was expected' : 'the vCPU thread turns without running the guest');
