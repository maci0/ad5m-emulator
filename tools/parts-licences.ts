#!/usr/bin/env bun
// Licences of what ad5m-emulator downloads from our releases: the native QEMU,
// the base pack and the bootloader. `ad5m-emulator --licences` prints them after
// its own, and the release of the native QEMU has them as LICENCES.txt.
//
// Usage: bun tools/parts-licences.ts OUT_FILE
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Component, type LicenceData, load, SYSTEMS } from '../web/src/licences/render.ts';
import { parsePacks, QEMU_FILES, RELEASES } from './verify/packs.ts';

const WEB = resolve(import.meta.dir, '../web');
const RULE = '='.repeat(78);

/** Not in ad5m-emulator itself. */
const isInside = ({ group, name }: Component): boolean =>
  group === 'native' || group === 'native-port' || group === 'boot' || group === 'pack' || (group === 'qemu' && name === 'eboard bootloader');

const WHERE = { native: 'in qemu-system-arm and qemu-img for Linux', 'native-port': 'in qemu-system-arm and qemu-img for', qemu: QEMU_FILES.bootloader, boot: 'in base-VERSION.pack', pack: 'in base-VERSION.pack' } as const;

/** Every component with its notices and source, then every text once. */
export function licences({ components, credits }: LicenceData, texts: ReadonlyMap<string, string>, releases: readonly string[]): string {
  const inside = components.filter(isInside);
  const names = new Map<string, string[]>();
  for (const c of inside) for (const t of c.texts) names.set(t.file, [...names.get(t.file) ?? [], `${c.name}: ${t.name}`]);
  const numbers = new Map([...names.keys()].map((file, i) => [file, i + 1]));
  const known = new Set(inside.map((c) => c.name));
  const source = ({ source: s }: Component) => [s.url, s.file, s.path && `in it: ${s.path}`].filter(Boolean).join(', ');
  const parts = inside.map((c) => [
    `${c.name} ${c.version} (${WHERE[c.group as keyof typeof WHERE]}${c.systems ? ` ${c.systems.map((s) => SYSTEMS[s]).join(' and ')}` : ''})`,
    `  Licence: ${c.licence}`,
    ...c.contains.map((x) => `  Contains: ${x}`),
    ...c.copyright.map((x) => `  ${x}`),
    `  Source: ${source(c)}`,
    ...(c.changes ?? []).map((x) => `  Changed by us: ${x.what}, ${x.path}`),
    ...(c.note ? [`  ${c.note}`] : []),
    `  Texts: ${c.texts.map((t) => numbers.get(t.file)).join(', ')}`,
  ].join('\n'));
  return `Licences of the files that ad5m-emulator downloads from its project

ad5m-emulator, qemu-system-arm and qemu-img are separate programs. For
ad5m-emulator run ad5m-emulator --licences. QEMU is under the GNU General
Public License, version 2, as a whole. There is no warranty, to the extent
permitted by law. FlashForge's software is not among them: the program downloads
it from FlashForge or a public archive.

The complete source code, with our patches and build scripts, is in the releases
that these files are in:
${releases.map((r) => `  ${RELEASES.replace('download/', 'tag/')}${r}`).join('\n')}
You may use another qemu-system-arm with ad5m-emulator --qemu FILE, for example
one that you built from that source with scripts/build-bundle-qemu.sh, for
Windows and macOS with scripts/build-port-qemu.sh.

${credits.filter((c) => known.has(c.component)).map((c) => c.text).join('\n')}

${parts.join('\n\n')}

${[...names].map(([file, uses]) => `${RULE}\nText ${numbers.get(file)}: ${uses.join('; ')}\n${RULE}\n\n${texts.get(file)!.trimEnd()}\n`).join('\n')}`;
}

if (import.meta.main) {
  const [out, ...more] = process.argv.slice(2);
  if (out === undefined || more.length > 0) {
    console.error('Usage: parts-licences.ts OUT_FILE');
    process.exit(2);
  }
  const { release } = parsePacks(readFileSync(join(WEB, 'src/disk/published-packs.json'), 'utf8'));
  const native = Object.values(JSON.parse(readFileSync(join(import.meta.dir, 'native-parts.json'), 'utf8')) as Record<string, { release: string }>);
  const { data, texts } = load(join(WEB, 'src/licences'), WEB);
  writeFileSync(out, licences(data, texts, [...new Set([...native.map((n) => n.release), ...(release === null ? [] : [release])])]));
}
