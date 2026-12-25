// What wasm/build.sh asks of QEMU's configure. The source, the image and docker are stubs: nothing is compiled.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const WITHOUT = ['--disable-qom-cast-debug', '--enable-trace-backends=nop'];
let root = '';

function script(path: string, text: string): void {
  writeFileSync(join(root, path), `#!/usr/bin/env bash\nset -euo pipefail\n${text}\n`, { mode: 0o755 });
}

beforeEach(() => {
  mkdirSync(join(ROOT, '.scratch'), { recursive: true });
  root = mkdtempSync(join(ROOT, '.scratch/wasmtest-'));
  for (const d of ['wasm', 'scripts', 'bin', 'src/configs/devices/arm-softmmu', 'src/hw/arm/ad5m']) mkdirSync(join(root, d), { recursive: true });
  cpSync(join(ROOT, 'wasm/build.sh'), join(root, 'wasm/build.sh'));
  writeFileSync(join(root, 'wasm/devices.mak'), 'CONFIG_AD5M=y\n');
  script('scripts/qemu-prepare.sh', `echo '${root}/src'`);
  script('wasm/image.sh', 'echo image');
  script('wasm/check-paths.sh', ':');
  // Leaves what configure and ninja would where -v ...:/obj points, and its arguments.
  script('bin/docker', `for a in "$@"; do case $a in *:/obj) obj=\${a%:/obj} ;; esac; done
printf '%s\\n' "$@" >'${root}/docker'
echo 'build x: ../src/x' >"$obj/build.ninja"
define='#define'
[[ " $* " != *' --disable-qom-cast-debug '* ]] || define='#undef'
echo "$define CONFIG_QOM_CAST_DEBUG" >"$obj/config-host.h"
touch "$obj"/qemu-system-arm.{js,wasm}`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function build(CHECKS?: string, variant = 'jit') {
  rmSync(join(root, 'docker'), { force: true });
  const { CHECKS: _c, BUILD_DIR: _b, QEMU_SRC: _q, ...env } = process.env;
  const r = Bun.spawnSync([join(root, 'wasm/build.sh'), variant], {
    env: { ...env, PATH: `${root}/bin:${process.env.PATH}`, ...(CHECKS !== undefined && { CHECKS }) }, timeout: 30_000,
  });
  const args = existsSync(join(root, 'docker')) ? readFileSync(join(root, 'docker'), 'utf8').split('\n') : null;
  return { code: r.exitCode, err: r.stderr.toString(), without: args && WITHOUT.filter((a) => args.includes(a)) };
}

test('the checks at casts and the trace points are left out, and CHECKS=1 keeps them', () => {
  for (const variant of ['jit', 'tci']) {
    expect(build(undefined, variant)).toEqual({ code: 0, err: '', without: WITHOUT });
    expect(build('1', variant)).toEqual({ code: 0, err: '', without: [] });
    expect(build('0', variant)).toEqual({ code: 0, err: '', without: WITHOUT });
  }
  expect(build('no')).toEqual({ code: 2, err: 'CHECKS is 0 or 1, not no\n', without: null });
});

test('objects of the same choice are used again, those of the other are not', () => {
  const object = join(root, 'build/wasm/obj/x.o');
  build();
  writeFileSync(object, '');
  build();
  expect(existsSync(object)).toBe(true);
  build('1');
  expect(existsSync(object)).toBe(false);
  writeFileSync(object, '');
  build('1');
  expect(existsSync(object)).toBe(true);
  build();
  expect(existsSync(object)).toBe(false);
});
