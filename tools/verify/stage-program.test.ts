// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveRelease } from './serve-release.ts';
import { addFiles, checkOptions, checkProgram, checkRelease, nativeOf, pinned } from './stage-program.ts';
import { headerOf } from './programs.ts';

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'ad5m-stage-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('only a file with the pinned size and SHA-256 passes', () => {
  const data = new TextEncoder().encode('qemu');
  const want = { size: 4, sha256: new Bun.CryptoHasher('sha256').update(data).digest('hex') };
  expect(pinned('q', data, want)).toBe(data);
  expect(() => pinned('q', new TextEncoder().encode('qemv'), want)).toThrow('q is not the file that is pinned');
});

const LINUX = { release: 'v1.0.0', files: { 'qemu-system-arm': { size: 1, sha256: 'a'.repeat(64) }, 'qemu-img': { size: 2, sha256: 'b'.repeat(64) } } };
const table = JSON.stringify({ 'linux-x64': LINUX, 'windows-x64': { ...LINUX, release: 'v1.1.0' } });

test('a program for another system, of another version or with another table is not staged', () => {
  const made = (system: string, text: string) => new Uint8Array(Buffer.concat([headerOf(system), Buffer.from(text)]));
  const good = made('windows-x64', `ad5m-emulator 1.1.0\n${table}`);
  expect(checkProgram('p', good, 'windows-x64', table, '1.1.0')).toBe(good);
  expect(() => checkProgram('p', good, 'macos-x64', table, '1.1.0')).toThrow('p is no program for macos-x64');
  expect(() => checkProgram('p', good, 'windows-x64', table, '1.1.1')).toThrow('p is not version 1.1.1');
  expect(() => checkProgram('p', good, 'windows-x64', `${table} `, '1.1.0')).toThrow('another tools/native-parts.json');
  expect(() => checkProgram('p', good, 'windows-x64', table, '1.1.0', '{"release":"v1.1.0"}')).toThrow('another published-packs.json');
});

test('the packs go into the same release, but no file replaces another one', () => {
  const [packs, out] = [join(dir, 'packs'), join(dir, 'out')];
  for (const d of [packs, out]) mkdirSync(d);
  for (const [d, name, text] of [[packs, 'base.pack', 'b'], [packs, 'source', 's'], [out, 'source', 's']] as const) writeFileSync(join(d, name), text);
  addFiles(packs, out);
  expect(readFileSync(join(out, 'base.pack'), 'utf8')).toBe('b');
  writeFileSync(join(out, 'source'), 't');
  expect(() => addFiles(packs, out)).toThrow('source of');
  expect(readFileSync(join(out, 'source'), 'utf8')).toBe('t');
});

test('a version brings only the native files that the table gives it, with the sources of their systems', () => {
  const archives = { native: new Map([['glibc', 'c']]), windows: new Map([['musl', 'd']]), macos: new Map() };
  const names = (version: string) => {
    const { files, sources } = nativeOf(table, archives, version);
    return [[...files.keys()], [...sources]];
  };
  expect(names('1.1.0')).toEqual([['qemu-system-arm-windows-x64.exe', 'qemu-img-windows-x64.exe'], [['musl', 'd']]]);
  expect(names('1.0.0')).toEqual([['qemu-system-arm-linux-x64', 'qemu-img-linux-x64'], [['glibc', 'c']]]);
  expect(names('1.1.1')).toEqual([[], []]);
  // Nobody has listed its parts.
  expect(() => nativeOf(JSON.stringify({ 'macos-x64': LINUX }), archives, '1.0.0')).toThrow('does not say what is linked into the native QEMU for macos-x64');
});

test('a native QEMU that refuses the options of new printers is not staged', () => {
  const made = (text: string) => new TextEncoder().encode(text);
  const good = made('ad5m: emmc can only be hs200 or legacy t113-regs/ths-heat t113-regs/cpu-speed');
  expect(checkOptions('q', good)).toBe(good);
  expect(() => checkOptions('q', made('ad5m: emmc can only be hs200 t113-regs/ths-heat'))).toThrow('q lacks the option cpuSpeed');
  expect(() => checkOptions('q', made('ad5m: emmc can only be hs200 t113-regs/cpu-speed'))).toThrow('q lacks the option timed');
  expect(() => checkOptions('q', made('t113-regs/ths-heat t113-regs/cpu-speed'))).toThrow('q lacks the option emmc');
  const at = (release: string) => JSON.stringify({ 'linux-x64': { ...LINUX, release: 'v1.3.0' }, 'macos-x64': { ...LINUX, release } });
  for (const release of ['v1.3.0', 'v1.10.0']) expect(() => checkRelease(at(release))).not.toThrow();
  expect(() => checkRelease(at('v1.2.0'))).toThrow('the native QEMU for macos-x64 is that of v1.2.0');
});

test('the server for the trial leads to the version and gives only files of the directory', async () => {
  writeFileSync(join(dir, 'a'), 'x');
  const server = serveRelease(dir, '1.2.3', 0, () => {});
  try {
    const at = (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`, { redirect: 'manual' });
    expect((await at('/latest')).headers.get('location')).toBe('/releases/tag/v1.2.3');
    expect(await (await at('/download/v1.2.3/a')).text()).toBe('x');
    // Published already.
    expect((await at('/download/v1.2.2/a')).headers.get('location')).toBe('https://github.com/maci0/ad5m-emulator/releases/download/v1.2.2/a');
    expect((await at('/download/machine-4/a')).headers.get('location')).toBe('https://github.com/maci0/ad5m-emulator/releases/download/machine-4/a');
    for (const path of ['/download/v1.2.3/b', '/a']) expect((await at(path)).status).toBe(404);
  } finally {
    await server.stop(true);
  }
});
