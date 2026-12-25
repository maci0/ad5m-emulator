// poll() under vclock.c waits in virtual time. No emulator: this process writes
// a twin region whose clock runs at four times the speed of the wall clock.
// Needs a C compiler.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AD5M_TWIN_REGION_SIZE, Ad5mTwinHeaderLayout, Ad5mTwinStateLayout } from '../../web/src/twin/layout.gen.ts';
import { start, stop } from '../lib/child.ts';
import { ROOT } from '../lib/paths.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { now, within } from '../lib/wait.ts';

const SPEED = 4;
const WAIT_MS = 200;
// Without the wait in virtual time each try takes SPEED times WAIT_MS. A single
// try once took 4121 ms on a host at load 200. That a thread did not get the CPU
// is an assumption; it was not caught in the act.
const LIMIT_MS = 2 * WAIT_MS;
const TRIES = 5;
const STATE = 0x1000;

function compile(out: string, ...args: string[]): string {
  const { exitCode, stderr } = Bun.spawnSync([process.env.CC ?? 'cc', '-O2', '-Wall', '-Wextra', '-Werror', ...args, '-o', out], { timeout: 60_000 });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return out;
}

test('poll() waits in virtual time', async () => {
  const dir = temporary('vclock');
  try {
    const library = compile(join(dir, 'vclock.so'), '-shared', '-fPIC', `-I${ROOT}/qemu/overlay/include`, join(import.meta.dir, 'vclock.c'));
    const program = compile(join(dir, 'poll-time'), join(import.meta.dir, 'poll-time.c'));
    const twin = join(dir, 'twin');
    writeFileSync(twin, new Uint8Array(AD5M_TWIN_REGION_SIZE));
    const region = Bun.mmap(twin, { shared: true });
    new Uint32Array(region.buffer, region.byteOffset)[Ad5mTwinHeaderLayout.off_state / 4] = STATE;
    const clock = new BigInt64Array(region.buffer, region.byteOffset + STATE + Ad5mTwinStateLayout.vtime_ns, 1);

    const child = start([program, String(WAIT_MS), String(LIMIT_MS), String(TRIES)], { stdout: 'pipe', env: { ...process.env, LD_PRELOAD: library, AD5M_TWIN: twin } });
    const began = now();
    const writer = setInterval(() => Atomics.store(clock, 0, BigInt(Math.round((now() - began) * SPEED * 1e9))), 1);
    try {
      const took = Number(await within('end of the waits', new Response(child.stdout as ReadableStream<Uint8Array>).text(), 20));
      console.log(`a wait of ${WAIT_MS} ms took ${took.toFixed(0)} ms of virtual time`);
      expect(took).toBeGreaterThanOrEqual(WAIT_MS);
      expect(took).toBeLessThan(LIMIT_MS);
    } finally {
      clearInterval(writer);
      await stop(child);
    }
  } finally {
    discard(dir);
  }
}, 60_000);
