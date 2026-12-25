// scripts/build-iap.sh with a compiler, a download and a hash of our own.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const NAME = 'gcc-arm-none-eabi-10.3-2021.10';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the script. `meanwhile` runs in the shell while it downloads, with $CACHE. */
function build(meanwhile: string) {
  const top = mkdtempSync(join(tmpdir(), 'ad5m-iap-'));
  dirs.push(top);
  const [root, bin, cache, made] = ['root', 'bin', 'cache', 'made'].map((d) => join(top, d)) as [string, string, string, string];
  for (const dir of [join(root, 'scripts'), join(root, 'firmware/eboard_iap'), bin, cache, join(made, NAME, 'bin')]) mkdirSync(dir, { recursive: true });
  copyFileSync(resolve(import.meta.dir, '../scripts/build-iap.sh'), join(root, 'scripts/build-iap.sh'));
  const tool = (path: string, text: string) => writeFileSync(path, `#!/bin/bash\n${text}\n`, { mode: 0o755 });
  tool(join(made, NAME, 'bin/arm-none-eabi-gcc'), 'printf code >"${@: -1}"');
  tool(join(made, NAME, 'bin/arm-none-eabi-objcopy'), 'cp "$3" "$4"');
  // The last but one argument is the file: curl ... -o FILE URL
  tool(join(bin, 'curl'), `tar -cjf "\${@: -2:1}" -C "$MADE" ${NAME}\n${meanwhile}`);
  tool(join(bin, 'sha256sum'), 'cat >/dev/null');
  const p = Bun.spawnSync(['bash', join(root, 'scripts/build-iap.sh')], {
    env: { ...process.env, PATH: `${bin}:${process.env['PATH']}`, AD5M_CACHE: cache, MADE: made, CACHE: join(cache, 'toolchains') }, timeout: 20_000,
  });
  return { code: p.exitCode, error: p.stderr.toString(), image: join(root, 'build/iap/eboard_iap_64k.bin'), toolchains: join(cache, 'toolchains') };
}

test('the compiler is fetched once, and nothing else is left', () => {
  const r = build('');
  expect(r.error).toStartWith('Downloading');
  expect(r.code).toBe(0);
  expect(statSync(r.image).size).toBe(65536);
  expect(readdirSync(r.toolchains)).toEqual([NAME]);
});

test('another build that was faster does not end this one', () => {
  const r = build(`cp -r "$MADE/${NAME}" "$CACHE/" && touch "$CACHE/${NAME}/of-the-other"`);
  expect(r.code).toBe(0);
  expect(readFileSync(r.image).subarray(0, 4).toString()).toBe('code');
  expect(existsSync(join(r.toolchains, NAME, 'of-the-other'))).toBe(true);
  expect(readdirSync(r.toolchains)).toEqual([NAME]);
});

test('a directory without a compiler in its place is an error', () => {
  const r = build(`mkdir -p "$CACHE/${NAME}/else"`);
  expect(r.code).not.toBe(0);
  expect(existsSync(r.image)).toBe(false);
});
