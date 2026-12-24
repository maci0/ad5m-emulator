#!/usr/bin/env bun
// Files of the archive that scripts/build-bundle.sh makes, beside the programs:
// the base pack, recipe and bootloader that published-packs.json pins, and the
// licences of everything but ad5m-emulator, which prints its own.
//
// Usage: bun tools/bundle-files.ts RELEASE_DIR OUT_DIR
//
// RELEASE_DIR has the files under their names in the release, as
// tools/verify/packs.ts stage leaves them.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { PinnedFile, PublishedPacks } from '../web/src/disk/published.ts';
import { type Component, type LicenceData, load } from '../web/src/licences/render.ts';
import { checkPair, packAsset, parsePacks, QEMU_FILES, recipeAsset, RELEASES } from './verify/packs.ts';

const WEB = resolve(import.meta.dir, '../web');
/** What a start without a version runs. */
const VERSION = '5.2.0';
const RULE = '='.repeat(78);

/** What the archive holds beside ad5m-emulator. */
const isInside = ({ group, name }: Component): boolean =>
  group === 'native' || group === 'boot' || group === 'pack' || (group === 'qemu' && name === 'eboard bootloader');

const WHERE = { native: 'in qemu-system-arm and qemu-img', qemu: QEMU_FILES.bootloader, boot: `in ${packAsset(VERSION)}`, pack: `in ${packAsset(VERSION)}` } as const;

/** Every component with its notices and source, then every text once. */
export function licences({ components, credits }: LicenceData, texts: ReadonlyMap<string, string>, release: string | null): string {
  const inside = components.filter(isInside);
  const names = new Map<string, string[]>();
  for (const c of inside) for (const t of c.texts) names.set(t.file, [...names.get(t.file) ?? [], `${c.name}: ${t.name}`]);
  const numbers = new Map([...names.keys()].map((file, i) => [file, i + 1]));
  const known = new Set(inside.map((c) => c.name));
  const source = ({ source: s }: Component) => [s.url, s.file, s.path && `in it: ${s.path}`].filter(Boolean).join(', ');
  const parts = inside.map((c) => [
    `${c.name} ${c.version} (${WHERE[c.group as keyof typeof WHERE]})`,
    `  Licence: ${c.licence}`,
    ...c.contains.map((x) => `  Contains: ${x}`),
    ...c.copyright.map((x) => `  ${x}`),
    `  Source: ${source(c)}`,
    ...(c.changes ?? []).map((x) => `  Changed by us: ${x.what}, ${x.path}`),
    ...(c.note ? [`  ${c.note}`] : []),
    `  Texts: ${c.texts.map((t) => numbers.get(t.file)).join(', ')}`,
  ].join('\n'));
  return `Licences of the files beside ad5m-emulator

ad5m-emulator, qemu-system-arm and qemu-img are separate programs. For
ad5m-emulator run ./ad5m-emulator --licences. QEMU is under the GNU General
Public License, version 2, as a whole. There is no warranty, to the extent
permitted by law. FlashForge's software is not here: the program downloads it.

The complete source code, with our patches and build scripts, is in the release
that this archive came with:
  ${RELEASES.replace('download/', 'tag/')}${release}
You may put another qemu-system-arm in the place of this one, for example one
that you built from that source with scripts/build-bundle-qemu.sh.

${credits.filter((c) => known.has(c.component)).map((c) => c.text).join('\n')}

${parts.join('\n\n')}

${[...names].map(([file, uses]) => `${RULE}\nText ${numbers.get(file)}: ${uses.join('; ')}\n${RULE}\n\n${texts.get(file)!.trimEnd()}\n`).join('\n')}`;
}

/** The files of the release for a start without a download of ours. Throws if one is not what the list pins. */
export function pinnedFiles(list: PublishedPacks, from: string): Map<string, Uint8Array> {
  const pack = list.packs.find((p) => p.version === VERSION);
  if (!pack || !list.qemu) throw new Error(`the list has no ${pack ? 'bootloader' : `pack of ${VERSION}`}`);
  const read = (name: string, want: PinnedFile): [string, Uint8Array] => {
    const data = readFileSync(join(from, name));
    if (data.length !== want.size || createHash('sha256').update(data).digest('hex') !== want.sha256) throw new Error(`${join(from, name)} is not the file that published-packs.json pins`);
    return [name, data];
  };
  const files = new Map([read(recipeAsset(VERSION), pack.recipe), read(packAsset(VERSION), pack.pack), read(QEMU_FILES.bootloader, list.qemu.bootloader)]);
  checkPair(VERSION, files.get(recipeAsset(VERSION))!, files.get(packAsset(VERSION))!);
  return files;
}

if (import.meta.main) {
  const [from, out, ...more] = process.argv.slice(2);
  if (from === undefined || out === undefined || more.length > 0) {
    console.error('Usage: bundle-files.ts RELEASE_DIR OUT_DIR');
    process.exit(2);
  }
  try {
    const list = parsePacks(readFileSync(join(WEB, 'src/disk/published-packs.json'), 'utf8'));
    const { data, texts } = load(join(WEB, 'src/licences'), WEB);
    for (const [name, bytes] of pinnedFiles(list, from)) writeFileSync(join(out, name), bytes);
    writeFileSync(join(out, 'LICENCES.txt'), licences(data, texts, list.release));
  } catch (e) {
    console.error(`bundle-files.ts: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
