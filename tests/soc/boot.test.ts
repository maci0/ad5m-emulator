// scripts/run-native.sh with the stock kernel. AD5M_KERNEL is the stock uImage
// with sunxi.dtb beside it, AD5M_DISK an eMMC image; a test without its input is
// skipped. AD5M_QEMU selects the binary.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mustRun, start, stop } from '../lib/child.ts';
import { DISK, QEMU, ROOT } from '../lib/paths.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { until } from '../lib/wait.ts';

const KERNEL = process.env.AD5M_KERNEL;

/** What stands on the console once `mark` is there. `log` is the option of the script, or the console is its output. */
async function boot(mark: string, seconds: number, log: boolean, ...args: string[]): Promise<string> {
  const dir = temporary('boot');
  const [output, own] = [join(dir, 'output'), join(dir, 'console')];
  const shown = log ? own : output;
  const fd = openSync(output, 'a');
  const script = start([join(ROOT, 'scripts/run-native.sh'), '--kernel', KERNEL!, ...(log ? ['--log', own] : []), ...args], {
    env: { ...process.env, QEMU }, stdout: Bun.file(fd), stderr: Bun.file(fd),
  });
  closeSync(fd);
  const read = (): string => (existsSync(shown) ? readFileSync(shown, 'latin1') : '');
  try {
    const alive = mustRun(script);
    await until(`"${mark}" on the console`, () => {
      if (read().includes(mark)) return true;
      alive();
      return false;
    }, seconds, 0.2);
    return read();
  } catch (e) {
    throw new Error(`${readFileSync(output, 'latin1').slice(-2000)}\n${read().slice(-2000)}`, { cause: e });
  } finally {
    await stop(script, 30);
    discard(dir);
  }
}

test.skipIf(!KERNEL)('the start script shows the console', async () => {
  await boot('uart uart3:', 60, false, '--icount', 'shift=1,sleep=off');
}, 100_000);

test.skipIf(!KERNEL || !DISK)('the stock kernel comes to the login', async () => {
  expect(await boot('login:', 100, true, '--disk', DISK!, '--icount', 'shift=1,sleep=on,align=on')).not.toContain('kernel BUG');
}, 140_000);
