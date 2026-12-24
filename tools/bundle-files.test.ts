// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { PublishedPacks } from '../web/src/disk/published.ts';
import { load } from '../web/src/licences/render.ts';
import { licences, pinnedFiles } from './bundle-files.ts';

const WEB = resolve(import.meta.dir, '../web');
const sha = (d: string) => createHash('sha256').update(d).digest('hex');
const pin = (d: string) => ({ size: d.length, sha256: sha(d) });
let dir = '';
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'ad5m-bundle-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('only the files that the list pins go into the archive', () => {
  const pack = 'pack';
  const recipe = JSON.stringify({ version: 2, local_only: false, ota: { sources: [{ url: 'https://example.org/Adventurer5MPro-5.2.0.tgz' }] },
    base: { pack_size: 4, chunks: [{ off: 0, comp_len: 4, comp_sha256: sha(pack) }] } });
  const list: PublishedPacks = { release: 'r', packs: [{ version: '5.2.0', recipe: pin(recipe), pack: pin(pack) }], sources: [], qemu: { js: pin('j'), wasm: pin('w'), bootloader: pin('boot') } };
  for (const [name, text] of [['recipe-5.2.0.json', recipe], ['base-5.2.0.pack', pack], ['eboard_iap_64k.bin', 'boot'], ['other', 'x']] as const) writeFileSync(join(dir, name), text);
  expect([...pinnedFiles(list, dir).keys()].sort()).toEqual(['base-5.2.0.pack', 'eboard_iap_64k.bin', 'recipe-5.2.0.json']);
  writeFileSync(join(dir, 'base-5.2.0.pack'), 'pacK');
  expect(() => pinnedFiles(list, dir)).toThrow('base-5.2.0.pack is not the file that published-packs.json pins');
  expect(() => pinnedFiles({ ...list, packs: [] }, dir)).toThrow('no pack of 5.2.0');
});

test('LICENCES.txt has notices, source and texts of everything beside the program, each text once', () => {
  const { data, texts } = load(join(WEB, 'src/licences'), WEB);
  const text = licences(data, texts, 'machine-9');
  const inside = data.components.filter((c) => ['native', 'boot', 'pack'].includes(c.group) || c.name === 'eboard bootloader');
  expect(inside.length).toBeGreaterThan(40);
  for (const c of inside) {
    expect(text).toContain(`\n${c.name} ${c.version} (${c.group === 'qemu' ? 'eboard_iap_64k.bin' : 'in '}`);
    for (const line of [...c.copyright, c.source.file ?? c.source.url]) expect(text).toContain(line);
    for (const t of c.texts) expect(text).toContain(texts.get(t.file)!.trimEnd());
  }
  expect(text.match(/^Text \d+: /gm)).toHaveLength(new Set(inside.flatMap((c) => c.texts.map((t) => t.file))).size);
  expect(text).toContain('/releases/tag/machine-9\n');
  // Bun and the parts of the page are in the program, which prints its own.
  expect(text).not.toContain('three.js');
});
