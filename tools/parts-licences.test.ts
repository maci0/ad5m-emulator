// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { load } from '../web/src/licences/render.ts';
import { licences } from './parts-licences.ts';

const WEB = resolve(import.meta.dir, '../web');

test('the text has notices, source and texts of everything that the program downloads from us, each text once', () => {
  const { data, texts } = load(join(WEB, 'src/licences'), WEB);
  const text = licences(data, texts, ['v1.0.9', 'v1.0.0']);
  const inside = data.components.filter((c) => ['native', 'native-port', 'boot', 'pack'].includes(c.group) || c.name === 'eboard bootloader');
  expect(inside.length).toBeGreaterThan(40);
  for (const c of inside) {
    expect(text).toContain(`\n${c.name} ${c.version} (${c.group === 'qemu' ? 'eboard_iap_64k.bin' : 'in '}`);
    for (const line of [...c.copyright, c.source.file ?? c.source.url]) expect(text).toContain(line);
    for (const t of c.texts) expect(text).toContain(texts.get(t.file)!.trimEnd());
  }
  expect(text.match(/^Text \d+: /gm)).toHaveLength(new Set(inside.flatMap((c) => c.texts.map((t) => t.file))).size);
  for (const release of ['v1.0.9', 'v1.0.0']) expect(text).toContain(`/releases/tag/${release}\n`);
  // Bun and the parts of the page are in the program, which prints its own.
  expect(text).not.toContain('three.js');
});
