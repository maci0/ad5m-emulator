// The place of the twin region, in a directory that stands in for /dev/shm.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AD5M_TWIN_REGION_SIZE } from './layout.ts';
import { placeTwin } from './twin-place.ts';

const SCRATCH = resolve(import.meta.dir, '../../.scratch');
let run = '';
let shared = '';

beforeEach(() => {
  mkdirSync(SCRATCH, { recursive: true });
  run = mkdtempSync(join(SCRATCH, 'twintest-'));
  shared = join(run, 'shm');
  mkdirSync(shared);
});
afterEach(() => {
  chmodSync(shared, 0o700);
  rmSync(run, { recursive: true, force: true });
});

test('each machine has a directory that only its user can read, with room for the whole region', () => {
  const [a, b] = [placeTwin(run, shared), placeTwin(run, shared)];
  expect(dirname(a.twin)).not.toBe(dirname(b.twin));
  expect(dirname(dirname(a.twin))).toBe(shared);
  expect(statSync(dirname(a.twin)).mode & 0o777).toBe(0o700);
  expect(statSync(a.twin).size).toBe(AD5M_TWIN_REGION_SIZE);
  a.remove();
  a.remove();
  expect(readdirSync(shared)).toEqual([b.twin.split('/').at(-2)!]);
});

test('without shared memory, or if it cannot be written, the file is in the directory of the run', () => {
  writeFileSync(join(run, 'twin.bin'), 'of the run before');
  expect(placeTwin(run, join(run, 'none')).twin).toBe(join(run, 'twin.bin'));
  expect(existsSync(join(run, 'twin.bin'))).toBe(false);
  if (process.getuid?.() === 0) return;
  chmodSync(shared, 0o500);
  expect(placeTwin(run, shared).twin).toBe(join(run, 'twin.bin'));
});

test('full shared memory is left as it was', () => {
  const r = Bun.spawnSync(['unshare', '-rm', 'sh', '-c', 'mount -t tmpfs -o size=4M none "$1" && exec "$2" -e "$3"', 'sh', shared, process.execPath,
    `const { placeTwin } = await import(${JSON.stringify(join(import.meta.dir, 'twin-place.ts'))}); console.log(placeTwin(${JSON.stringify(run)}, ${JSON.stringify(shared)}).twin, require('node:fs').readdirSync(${JSON.stringify(shared)}).length);`], { timeout: 60_000 });
  // Not every host lets a user mount.
  if (r.exitCode !== 0 && /unshare|mount/.test(r.stderr.toString())) return;
  expect([r.stdout.toString(), r.stderr.toString()]).toEqual([`${join(run, 'twin.bin')} 0\n`, '']);
}, 60_000);

test('what killed starts left is deleted, and nothing else', async () => {
  const gone = Bun.spawn(['true']);
  await gone.exited;
  const make = (name: string, qemu?: number) => {
    mkdirSync(join(shared, name));
    writeFileSync(join(shared, name, 'twin.bin'), '');
    if (qemu !== undefined) writeFileSync(join(shared, name, 'qemu'), String(qemu));
  };
  make(`ad5m-twin-${gone.pid}-dead`, gone.pid);
  make(`ad5m-twin-${gone.pid}-early`);
  make(`ad5m-twin-${gone.pid}-outlived`, process.pid);
  make(`ad5m-twin-${process.pid}-runs`);
  make('ad5m-twin-x');
  make('other');
  mkdirSync(join(run, 'elsewhere'));
  symlinkSync(join(run, 'elsewhere'), join(shared, `ad5m-twin-${gone.pid}-link`));
  const place = placeTwin(run, shared);
  place.remove();
  expect(readdirSync(shared).sort()).toEqual([`ad5m-twin-${gone.pid}-link`, `ad5m-twin-${gone.pid}-outlived`, `ad5m-twin-${process.pid}-runs`, 'ad5m-twin-x', 'other'].sort());
  // Those of another user stay: here everybody else is.
  make(`ad5m-twin-${gone.pid}-theirs`);
  const real = process.getuid;
  process.getuid = () => -1;
  try {
    placeTwin(run, shared).remove();
  } finally {
    process.getuid = real!;
  }
  expect(existsSync(join(shared, `ad5m-twin-${gone.pid}-theirs`))).toBe(true);
});
