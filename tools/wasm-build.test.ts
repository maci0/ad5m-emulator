// What wasm/build.sh asks of QEMU's configure, and which profile it takes. The source, the image and docker are stubs: nothing is compiled.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const WITHOUT = ['--disable-qom-cast-debug', '--enable-trace-backends=nop'];
const PLAIN = 'Build without a profile\n';
const sum = (text: string): string => createHash('sha256').update(text).digest('hex');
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
  compiler('');
  // Leaves what configure and ninja would where -v ...:/obj points, and its arguments.
  script('bin/docker', `for a in "$@"; do case $a in *:/obj) obj=\${a%:/obj} ;; esac; done
printf '%s\\n' "$@" >'${root}/docker'
echo 'build x: ../src/x' >"$obj/build.ninja"
define='#define'
[[ " $* " != *' --disable-qom-cast-debug '* ]] || define='#undef'
echo "$define CONFIG_QOM_CAST_DEBUG" >"$obj/config-host.h"
touch "$obj"/qemu-system-arm.{js,wasm}
cat '${root}/said'`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function build(env: { CHECKS?: string; PROFILE?: string; RELEASE?: string } = {}, variant = 'jit') {
  rmSync(join(root, 'docker'), { force: true });
  const { CHECKS: _c, PROFILE: _p, RELEASE: _r, EMCC_EXTRA: _e, BUILD_DIR: _b, QEMU_SRC: _q, ...rest } = process.env;
  const r = Bun.spawnSync([join(root, 'wasm/build.sh'), variant], { env: { ...rest, PATH: `${root}/bin:${process.env.PATH}`, ...env }, timeout: 30_000 });
  const args = existsSync(join(root, 'docker')) ? readFileSync(join(root, 'docker'), 'utf8') : null;
  const out = r.stdout.toString();
  return {
    code: r.exitCode, out, err: r.stderr.toString(), last: out.trimEnd().split('\n').at(-1), built: args !== null,
    without: args && WITHOUT.filter((a) => args.split('\n').includes(a)), optimised: args?.includes('-fprofile-use=/obj/qemu.profdata -flto') ?? false,
  };
}
const pin = (text: string): void => writeFileSync(join(root, 'wasm/profile.sha256'), `${text}\n`);
const inGit = (text: string): void => writeFileSync(join(root, 'wasm/profile.profdata'), text);
/** What the next build prints. */
const compiler = (text: string): void => writeFileSync(join(root, 'said'), text);
const unfit = (file: string, name: string, count: number): string =>
  `warning: ${file}: function control flow change detected (hash mismatch) ${name} Hash = 742261418966908927 up to ${count} count discarded [-Wbackend-plugin]\n`;
/** `n` functions, the last with the highest count. */
const unfits = (n: number): string => Array.from({ length: n }, (_, i) => unfit('../src/hw/a.c', `f${i}`, i)).join('');
const output = (): boolean => existsSync(join(root, 'build/wasm/qemu-system-arm.wasm'));
const LIMIT = Number(/^limit=(\d+)$/m.exec(readFileSync(join(ROOT, 'wasm/build.sh'), 'utf8'))?.[1]);

test('the checks at casts and the trace points are left out, and CHECKS=1 keeps them', () => {
  for (const variant of ['jit', 'tci']) {
    expect(build({}, variant)).toMatchObject({ code: 0, err: '', without: WITHOUT });
    expect(build({ CHECKS: '1' }, variant)).toMatchObject({ code: 0, err: '', without: [] });
    expect(build({ CHECKS: '0' }, variant)).toMatchObject({ code: 0, err: '', without: WITHOUT });
  }
  expect(build({ CHECKS: 'no' })).toMatchObject({ code: 2, err: 'CHECKS is 0 or 1, not no\n', built: false });
});

test('objects of the same choice are used again, those of the other are not', () => {
  const object = join(root, 'build/wasm/obj/x.o');
  build();
  writeFileSync(object, '');
  build();
  expect(existsSync(object)).toBe(true);
  build({ CHECKS: '1' });
  expect(existsSync(object)).toBe(false);
  writeFileSync(object, '');
  build({ CHECKS: '1' });
  expect(existsSync(object)).toBe(true);
  build();
  expect(existsSync(object)).toBe(false);
});

test('a pinned profile is taken without being asked for, and the first and the last line name it', () => {
  pin(sum('counts'));
  inGit('counts');
  const r = build();
  expect(r).toMatchObject({ code: 0, built: true, optimised: true, without: WITHOUT });
  expect(r.out).toStartWith(`Build with the profile ${sum('counts')}\n`);
  expect(r.last).toBe(`${root}/build/wasm is built WITH the profile ${sum('counts')} and LTO, 0 functions do not fit`);
  expect(readFileSync(join(root, 'build/wasm/obj/qemu.profdata'), 'utf8')).toBe('counts');
});

test('a pinned profile that is missing or another ends the script before anything is built', () => {
  pin(sum('counts'));
  const missing = build();
  expect(missing).toMatchObject({ code: 2, out: '', built: false });
  expect(missing.err).toContain('wasm/profile.profdata is missing');
  inGit('other');
  const wrong = build();
  expect(wrong).toMatchObject({ code: 2, out: '', built: false });
  expect(wrong.err).toContain(`its SHA-256 is ${sum('other')}, not ${sum('counts')}`);
  for (const text of ['', 'no sum']) {
    pin(text);
    expect(build()).toMatchObject({ code: 2, built: false });
  }
});

test('a path is checked in the same way', () => {
  const file = join(root, 'mine');
  writeFileSync(file, 'counts');
  expect(build({ PROFILE: file })).toMatchObject({ code: 2, built: false });
  pin(sum('counts'));
  inGit('other');
  expect(build({ PROFILE: file })).toMatchObject({ code: 0, optimised: true });
  writeFileSync(file, 'other');
  expect(build({ PROFILE: file })).toMatchObject({ code: 2, built: false });
  expect(build({ PROFILE: join(root, 'nowhere') }).err).toContain('nowhere is missing');
});

test('no profile only where none is pinned, or by PROFILE=none, and the last line says so', () => {
  const plain = { code: 0, built: true, optimised: false, without: WITHOUT, last: `${root}/build/wasm is built WITHOUT a profile and LTO` };
  const before = build();
  expect(before).toMatchObject(plain);
  expect(before.out).toStartWith(PLAIN);
  pin(sum('counts'));
  const none = build({ PROFILE: 'none' });
  expect(none).toMatchObject(plain);
  expect(none.out).toStartWith(PLAIN);
});

test('tci has no profile, and that has to be said where one is pinned', () => {
  expect(build({}, 'tci')).toMatchObject({ code: 0, optimised: false });
  pin(sum('counts'));
  inGit('counts');
  expect(build({}, 'tci')).toMatchObject({ code: 2, built: false });
  expect(build({ PROFILE: 'none' }, 'tci')).toMatchObject({ code: 0, optimised: false });
});

test('objects of a build without a profile are not used for one with it', () => {
  build();
  pin(sum('counts'));
  inGit('counts');
  const r = build();
  expect(r).toMatchObject({ code: 2, built: false });
  expect(r.err).toContain('use an empty BUILD_DIR');
});

test('functions that do not fit the profile are counted once each, without the stubs', () => {
  pin(sum('counts'));
  inGit('counts');
  compiler(unfits(7) + unfit('../src/stubs/icount.c', 'icount_get', 900) + unfit('../src/hw/usb/bus-stub.c', 'qmp_x_query_usb', 800) + unfits(3));
  const r = build();
  expect(r.code).toBe(0);
  expect(r.out).toContain('7 functions do not fit the profile. The highest counts that were lost:\n6 f6 ../src/hw/a.c\n5 f5 ../src/hw/a.c\n');
  expect(r.last).toEndWith('and LTO, 7 functions do not fit');
  // ninja has nothing to compile: the objects are still those.
  compiler('');
  expect(build().last).toEndWith('and LTO, 7 functions do not fit');
});

test('a release stops at a profile of another source, and leaves no output', () => {
  pin(sum('counts'));
  inGit('counts');
  compiler(unfits(LIMIT + 1));
  const r = build({ RELEASE: '1' });
  expect(r.code).toBe(1);
  expect(r.err).toContain(`${LIMIT + 1} functions do not fit, ${LIMIT} may`);
  expect(output()).toBe(false);
});

test('a release needs a decision: the sum of a profile, or the word none', () => {
  const plain = { code: 0, built: true, optimised: false, last: `${root}/build/wasm is built WITHOUT a profile and LTO` };
  inGit('counts');
  for (const decide of [() => {}, () => writeFileSync(join(root, 'wasm/profile.sha256'), '')]) {
    decide();
    for (const PROFILE of [undefined, 'none']) {
      const r = build({ RELEASE: '1', ...(PROFILE && { PROFILE }) });
      expect(r).toMatchObject({ code: 2, out: '', built: false });
      expect(r.err).toContain('wasm/profile.sha256 is missing or empty');
    }
  }
  pin('nothing');
  expect(build({ RELEASE: '1' })).toMatchObject({ code: 2, built: false });
  pin('none');
  expect(build({ RELEASE: '1' })).toMatchObject(plain);
  rmSync(join(root, 'build'), { recursive: true });
  expect(build({ RELEASE: '1', PROFILE: 'none' })).toMatchObject(plain);
  expect(build()).toMatchObject(plain);
  expect(build({ PROFILE: join(root, 'wasm/profile.profdata') })).toMatchObject({ code: 2, built: false });
});

test('a release does not leave out the profile that is pinned', () => {
  pin(sum('counts'));
  inGit('counts');
  const r = build({ RELEASE: '1', PROFILE: 'none' });
  expect(r).toMatchObject({ code: 2, out: '', built: false });
  expect(r.err).toContain('wasm/profile.sha256 names a profile');
  expect(build({ RELEASE: '1' })).toMatchObject({ code: 0, optimised: true });
});

test('a release is built in an empty directory, with as many as may not fit', () => {
  pin(sum('counts'));
  inGit('counts');
  compiler(unfits(LIMIT));
  expect(build({ RELEASE: '1' })).toMatchObject({ code: 0, optimised: true });
  expect(output()).toBe(true);
  expect(build({ RELEASE: '1' })).toMatchObject({ code: 2, built: false });
  expect(build({ RELEASE: 'yes' })).toMatchObject({ code: 2, err: 'RELEASE is 0 or 1, not yes\n', built: false });
});
