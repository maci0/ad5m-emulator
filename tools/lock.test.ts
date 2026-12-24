// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { take } from './lock.ts';

const dir = mkdtempSync(join(tmpdir(), 'ad5m lock ä-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('one holder at a time, for each name and each directory', async () => {
  const one = await take(dir, 'a');
  expect(one).not.toBeNull();
  expect(await take(dir, 'a')).toBeNull();
  const others = [await take(dir, 'b'), await take(join(dir, 'c'), 'a')];
  expect(others).not.toContain(null);
  one!.release();
  await Bun.sleep(50);
  const again = await take(dir, 'a');
  expect(again).not.toBeNull();
  for (const lock of [again, ...others]) lock!.release();
});

test('the lock of another process ends with it, also when it is killed', async () => {
  const code = `const { take } = await import(${JSON.stringify(resolve(import.meta.dir, 'lock.ts'))}); console.log(await take(${JSON.stringify(dir)}, 'k') !== null); setInterval(() => {}, 1000);`;
  const other = Bun.spawn([process.execPath, '-e', code], { stdout: 'pipe', stderr: 'inherit', timeout: 30_000 });
  for await (const part of other.stdout) {
    expect(new TextDecoder().decode(part).trim()).toBe('true');
    break;
  }
  expect(await take(dir, 'k')).toBeNull();
  other.kill('SIGKILL');
  await other.exited;
  let got = await take(dir, 'k');
  for (const end = Date.now() + 5000; got === null && Date.now() < end; got = await take(dir, 'k')) await Bun.sleep(20);
  expect(got).not.toBeNull();
  got!.release();
});
