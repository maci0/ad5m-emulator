// scripts/qemu-prepare.sh with a small archive in the place of QEMU's.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dir, '..');
const NAME = 'qemu-0.0.1';
let dir = '';

beforeEach(() => {
  mkdirSync(join(ROOT, '.scratch'), { recursive: true });
  dir = mkdtempSync(join(ROOT, '.scratch/preparetest-'));
  mkdirSync(join(dir, NAME, 'hw/arm'), { recursive: true });
  writeFileSync(join(dir, NAME, 'hw/arm/meson.build'), 'old\n');
  expect(Bun.spawnSync(['tar', '-cJf', `${NAME}.tar.xz`, NAME], { cwd: dir, timeout: 60_000 }).exitCode).toBe(0);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A clone in `name` whose QEMU is the small archive. */
function clone(name: string) {
  const root = join(dir, name);
  mkdirSync(join(root, 'qemu/patches'), { recursive: true });
  mkdirSync(join(root, 'qemu/overlay'));
  cpSync(join(ROOT, 'scripts/qemu-prepare.sh'), join(root, 'scripts/qemu-prepare.sh'));
  const archive = join(dir, `${NAME}.tar.xz`);
  writeFileSync(join(root, 'qemu/patches/1.patch'), '--- a/hw/arm/meson.build\n+++ b/hw/arm/meson.build\n@@ -1 +1 @@\n-old\n+new\n');
  writeFileSync(join(root, 'qemu/VERSION'), `QEMU_VERSION=0.0.1\nQEMU_SHA256=${createHash('sha256').update(readFileSync(archive)).digest('hex')}\nQEMU_URL='${pathToFileURL(archive).href}'\n`);
  const cache = join(root, 'cache');
  mkdirSync(cache);
  const run = () => {
    const r = Bun.spawnSync([join(root, 'scripts/qemu-prepare.sh')], { env: { ...process.env, AD5M_CACHE: cache }, timeout: 60_000 });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  return { root, kept: join(cache, `${NAME}.tar.xz`), run };
}

test('a damaged download is fetched again, and stdout has only the directory', () => {
  const { root, kept, run } = clone('clone');
  const src = join(root, '.scratch', NAME);
  for (const before of [null, 'damaged']) {
    if (before !== null) writeFileSync(kept, before);
    const { code, out, err } = run();
    expect([code, out]).toEqual([0, `${src}\n`]);
    expect(err).toContain('Downloading the source of QEMU 0.0.1');
  }
  expect(readFileSync(join(src, 'hw/arm/meson.build'), 'utf8')).toBe('new\n');
  expect(run().err).toBe('');
});

test('another file than the pinned one is refused and not kept', () => {
  const { root, kept, run } = clone('clone');
  const version = join(root, 'qemu/VERSION');
  writeFileSync(version, readFileSync(version, 'utf8').replace(/(SHA256=)./, '$1x'));
  const { code, err } = run();
  expect(code).toBe(1);
  expect(err).toContain('is not the expected file');
  expect(existsSync(kept)).toBe(false);
});

test('a path that QEMU refuses is told before the download', () => {
  const { root, kept, run } = clone('my clone');
  expect(run()).toEqual({ code: 1, out: '', err: `QEMU cannot be built in ${root}: the path has a space or a colon. Move the clone to another directory.\n` });
  expect(existsSync(kept)).toBe(false);
});
