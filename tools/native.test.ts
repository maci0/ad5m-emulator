// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getNative, nativeAsset, nativeDir, nativeParts, type NativeParts, systemName, tidyNative } from './native.ts';

const SYSTEM = 'linux-x64';
const partsOf = (seed: string): NativeParts => {
  const file = { size: 1, sha256: new Bun.CryptoHasher('sha256').update(seed).digest('hex') };
  return { release: 'v9.0.0', files: { 'qemu-system-arm': file, 'qemu-img': file } };
};
let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'ad5m native ü-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const get = (text: string) => async (_: string, __: unknown, path: string) => writeFileSync(path, text);
const age = (path: string, hours: number) => utimesSync(join(path, 'used'), new Date(), new Date(Date.now() - hours * 3_600_000));

test('systems and names', () => {
  expect([systemName('linux', 'x64'), systemName('darwin', 'arm64'), systemName('win32', 'x64')]).toEqual(['linux-x64', 'macos-arm64', 'windows-x64']);
  expect([nativeAsset('qemu-img', 'linux-x64'), nativeAsset('qemu-img', 'windows-x64')]).toEqual(['qemu-img-linux-x64', 'qemu-img-windows-x64.exe']);
});

test('the table names what Linux gets, and a damaged one is refused', () => {
  const text = readFileSync(join(import.meta.dir, 'native-parts.json'), 'utf8');
  expect(nativeParts(text, SYSTEM)!.release).toMatch(/^v\d+\.\d+\.\d+$/);
  expect(nativeParts(text, 'plan9-mips')).toBeUndefined();
  expect(() => nativeParts(text.replace(/"v\d+\.\d+\.\d+"/, '"../x"'), SYSTEM)).toThrow('native-parts.json is damaged');
  expect(() => nativeParts(text.replace(/"sha256": "../, '"sha256": "zz'), SYSTEM)).toThrow('native-parts.json is damaged');
});

test('both files lie together, may be run, and one that does not run here is told', async () => {
  const names: string[] = [];
  const qemu = await getNative(partsOf('a'), SYSTEM, dir, (asset, want, path) => (names.push(asset), get('#!/bin/sh\n')(asset, want, path)));
  expect(names).toEqual(['qemu-system-arm-linux-x64', 'qemu-img-linux-x64']);
  expect(readdirSync(join(qemu, '..')).sort()).toEqual(['qemu-img', 'qemu-system-arm', 'used']);
  expect(statSync(qemu).mode & 0o777).toBe(0o755);
  await expect(getNative(partsOf('b'), SYSTEM, dir, get('#!/bin/sh\necho no such thing >&2; exit 3\n'))).rejects.toThrow('The native QEMU does not run on this computer: no such thing');
  await expect(getNative(partsOf('c'), SYSTEM, dir, get('\x7fELF'))).rejects.toThrow('The native QEMU does not run on this computer: ');
});

test('the build of this version and the one used before it stay, others go, and only what was put there', async () => {
  const all = ['a', 'b', 'c', 'd'].map(partsOf);
  const at = all.map((p) => nativeDir(dir, p));
  for (const [i, parts] of all.entries()) {
    if (i === 1) writeFileSync(join(at[0]!, 'mine'), 'x');
    await getNative(parts, SYSTEM, dir, get('#!/bin/sh\n'));
    age(at[i]!, 10 - i);
  }
  mkdirSync(join(dir, 'native/other'));
  // The third made the first go already.
  expect(at.map((path) => existsSync(path))).toEqual([true, false, true, true]);
  expect(readdirSync(at[0]!)).toEqual(['mine']);
  // Back to the third: the fourth is the other one now.
  tidyNative(dir, at[2]!);
  expect(at.map((path) => existsSync(join(path, 'qemu-img')))).toEqual([false, false, true, true]);
  expect(existsSync(join(dir, 'native/other'))).toBe(true);
});
