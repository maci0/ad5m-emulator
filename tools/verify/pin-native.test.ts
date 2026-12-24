// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeParts, openSystems } from '../native.ts';
import { headerOf } from './programs.ts';
import { pinNative, systemOf, TABLE } from './pin-native.ts';

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'ad5m pin ü-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('the header tells the system of a program', () => {
  for (const system of ['linux-x64', 'windows-x64', 'macos-arm64', 'macos-x64']) expect(systemOf(headerOf(system))).toBe(system);
  for (const other of [new Uint8Array(3), new Uint8Array(256), new TextEncoder().encode('#!/bin/sh\n'.repeat(20))]) expect(systemOf(other)).toBeNull();
  expect(systemOf(new Uint8Array(readFileSync(process.execPath)))).toBe(process.platform === 'linux' && process.arch === 'x64' ? 'linux-x64' : expect.anything());
});

test('an open system is no part of a program; pinned from its files it is, and the others stay as they are', () => {
  const real = JSON.parse(readFileSync(TABLE, 'utf8')) as Record<string, unknown>;
  const text = `${JSON.stringify({ 'linux-x64': real['linux-x64'], 'windows-x64': { release: 'v1.1.0', files: null } })}\n`;
  expect(openSystems(text)).toEqual(['windows-x64']);
  expect(() => nativeParts(text, 'windows-x64')).toThrow('damaged');
  const from = join(dir, 'from');
  mkdirSync(from);
  writeFileSync(join(from, 'qemu-system-arm.exe'), headerOf('windows-x64'));
  writeFileSync(join(from, 'qemu-img.exe'), headerOf('macos-x64'));
  const pin = (release = 'v1.1.0', system = 'windows-x64') => pinNative(text, release, join(dir, 'out'), new Map([[system, from]]));
  expect(pin).toThrow('qemu-img.exe is no program for windows-x64');
  writeFileSync(join(from, 'qemu-img.exe'), headerOf('windows-x64'));
  expect(() => pin('1.1')).toThrow('is no release');
  expect(() => pin('v1.1.0', 'plan9-mips')).toThrow('has no plan9-mips');
  const pinned = pin();
  expect(openSystems(pinned)).toEqual([]);
  const sha256 = new Bun.CryptoHasher('sha256').update(headerOf('windows-x64')).digest('hex');
  expect(nativeParts(pinned, 'windows-x64')).toEqual({ release: 'v1.1.0', files: { 'qemu-system-arm': { size: 256, sha256 }, 'qemu-img': { size: 256, sha256 } } });
  expect((JSON.parse(pinned) as typeof real)['linux-x64']).toEqual(real['linux-x64']);
  expect(readdirSync(join(dir, 'out')).sort()).toEqual(['qemu-img-windows-x64.exe', 'qemu-system-arm-windows-x64.exe']);
});
