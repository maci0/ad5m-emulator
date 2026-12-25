// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { draftReader, filesOf, fill } from './release-files.ts';

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'ad5m-files-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const pin = (text: string) => ({ size: text.length, sha256: new Bun.CryptoHasher('sha256').update(text).digest('hex') });
const bytes = (text: string) => new TextEncoder().encode(text);
const list = readFileSync(resolve(import.meta.dir, '../../web/src/disk/published-packs.json'), 'utf8');
const { release } = JSON.parse(list) as { release: string };
const table = JSON.stringify({ 'linux-x64': { release: 'v9.0.0', files: { 'qemu-system-arm': pin('q'), 'qemu-img': pin('i') } } });

test('only what the version itself brings is needed', () => {
  const names = (own: string) => [...filesOf(own, 'linux-x64', list, table).keys()].sort();
  const packs = ['base-5.1.9.pack', 'base-5.2.0.pack', 'eboard_iap_64k.bin', 'qemu-system-arm.js', 'qemu-system-arm.wasm', 'recipe-5.1.9.json', 'recipe-5.2.0.json'];
  expect(names(release.slice(1))).toEqual(packs);
  expect(names('9.0.0')).toEqual(['qemu-img-linux-x64', 'qemu-system-arm-linux-x64']);
  expect(names('9.0.1')).toEqual([]);
});

test('files of a draft come by the id of the asset', () => {
  const asked: string[][] = [];
  const read = draftReader('77', (args) => (asked.push(args), bytes(args.includes('--jq') ? '5 a\n6 b\n' : 'x')));
  expect(new TextDecoder().decode(read('b'))).toBe('x');
  expect(asked.map((a) => a.find((x) => x.startsWith('repos/')))).toEqual(['repos/maci0/ad5m-emulator/releases/77/assets?per_page=100', 'repos/maci0/ad5m-emulator/releases/assets/6']);
  expect(() => read('c')).toThrow('c is not in draft 77');
  for (const id of ['', '0', 'v1.2.0', '7/../8']) expect(() => draftReader(id, () => bytes(''))).toThrow('a number');
});

test('a file with other bytes stops, whether it is loaded or was there', async () => {
  const files = new Map([['a', pin('good')]]);
  await expect(fill(dir, files, () => bytes('evil'))).rejects.toThrow('a is not the file that is pinned');
  expect(readdirSync(dir)).toEqual([]);
  await fill(dir, files, () => bytes('good'));
  await fill(dir, files, () => { throw new Error('asked again'); });
  writeFileSync(join(dir, 'a'), 'evil');
  await expect(fill(dir, files, () => bytes('good'))).rejects.toThrow('a is not the file that is pinned');
  expect(readFileSync(join(dir, 'a'), 'utf8')).toBe('evil');
});
