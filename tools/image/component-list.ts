#!/usr/bin/env bun
// Lists what a base.pack holds: licence, source, size and what must go with it.
//
// The source archives are looked up by name below the --sources directories and
// checked against the SHA-256 in components.json. Loader and U-Boot come from
// licence-sources.json. The table goes to stdout as Markdown.
// SPDX-License-Identifier: GPL-2.0-or-later

import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { download, findArchive, nameOf } from './archives.ts';
import { options, run } from './args.ts';
import { sha256File } from './build-disk.ts';
import { byText } from './fsmap.ts';
import { type Entry, HAND, type Listed, readJson } from './licence-data.ts';

// What the licences ask of someone who distributes binaries. A reading of the
// texts, not legal advice.
export const SOURCE = 'complete source with patches and build scripts';
const TEXT = 'licence text with copyright notices';
const REPLACEABLE = 'library stays replaceable (it is a shared file)';
const ADVERTISING = 'acknowledgement in advertising that names its features';
const DUTIES: readonly [licence: RegExp, asked: readonly string[]][] = [
  [/\bL?GPL-/i, [TEXT, SOURCE]],
  [/\bLGPL-/i, [REPLACEABLE]],
  [/\bMPL-2\.0/i, [TEXT, SOURCE]],
  [/\bApache-2\.0/i, [TEXT, 'NOTICE file if there is one', 'note of changes']],
  [/\bOpenSSL\b/i, [TEXT, ADVERTISING]],
  [/BSD-4-Clause|MIT-advertising/i, [TEXT, ADVERTISING]],
  [/\b(MIT|BSD-[23]-Clause|ISC|curl|BSL-1\.0|Python-2\.0|bzip2-1\.0\.6)\b/i, [TEXT]],
  [/\bFTL\b/i, ['credit to the FreeType project in the documentation']],
  [/\bIJG\b/i, ['credit to the Independent JPEG Group in the documentation']],
  [/\beCos-2\.0/i, [TEXT, SOURCE]],
  [/\b(Beerware|IBM-pibs)\b/i, [TEXT]],
  // "blessing" is the SPDX name of the notice of SQLite, whose author disclaims copyright.
  [/\b(Zlib|Libpng|blessing)\b|public.domain/i, []],
];
/** Offered under a choice of licences; the one without a source duty is taken. */
const CHOSEN: Readonly<Record<string, string>> = { 'wqy-microhei': 'Apache-2.0' };
const ROOT = join(import.meta.dir, '../..');
const IN_TREE = new Set(['ad5m-emulator', 'ad5m-loader']);
/** One program under the GPL as a whole, which section 3 of the LGPL allows. */
const ONE_PROGRAM = new Set(['u-boot']);
export const OURS = { 'fs-metadata': 'ext4 and FAT32 structures', generated: 'partition tables, environment, identity files' };

/** What the licences of a component and its bundled code ask for. */
export function duties(name: string, spdx: string, contains: readonly string[] = []): string[] {
  const found = new Set([CHOSEN[name] ?? spdx, ...contains].flatMap((text) => {
    const rules = DUTIES.filter(([licence]) => licence.test(text));
    if (!rules.length) throw new Error(`${name}: no rule for licence ${text}`);
    return rules.flatMap(([, asked]) => asked);
  }));
  if (ONE_PROGRAM.has(name)) found.delete(REPLACEABLE);
  return [...found];
}

const number = (n: number): string => n.toLocaleString('en');

const USAGE = `Usage: bun tools/image/component-list.ts --summary SUMMARY.json --components tools/rootfs/components.json --sources DIR [--sources DIR]...

  --summary FILE  output of make-recipe.ts
  --collect DIR   also copy the archives and patches that have to be offered, for packs.ts stage; DIR must be new
  --download DIR  load archives that are in no --sources directory into DIR`;

export async function main(args: string[]): Promise<number> {
  const o = options(args, {
    summary: { type: 'string' }, components: { type: 'string' }, sources: { type: 'string', multiple: true }, collect: { type: 'string' }, download: { type: 'string' },
  }, ['summary', 'components', 'sources']);
  const { base_bytes_by_component: sizes } = readJson<{ base_bytes_by_component: Record<string, number> }>(o.summary!);
  const listed = readJson<Listed>(o.components!);
  const components: Record<string, Entry> = { ...listed.components, ...readJson<{ boot: Record<string, Entry> }>(HAND).boot };
  const unknown = Object.keys(sizes).filter((n) => !(n in components) && !(n in OURS)).sort(byText);
  if (unknown.length) throw new Error(`not in ${o.components}: ${unknown.join(', ')}`);
  if (o.collect) {
    mkdirSync(dirname(o.collect), { recursive: true });
    mkdirSync(o.collect);
  }

  console.log('| Component | Version | Licence | Raw bytes in the pack | Source archive | Archive bytes | Asked for |');
  console.log('|---|---|---|---:|---|---:|---|');
  const needed = new Map<string, number>();
  const missing: string[] = [];
  for (const name of Object.keys(components).filter((n) => n in sizes).sort((a, b) => sizes[b]! - sizes[a]! || byText(a, b))) {
    const { version, spdx, source, contains = [], buildroot_patches: patches = [] } = components[name]!;
    const asked = duties(name, spdx, contains);
    if (IN_TREE.has(name)) {
      console.log(`| ${name} | ${version} | ${spdx} | ${number(sizes[name]!)} | this repository | | ${asked.join('; ')} |`);
      continue;
    }
    const file = nameOf(source);
    let path = findArchive(file, o.sources!);
    if (path && source.sha256 && sha256File(path) !== source.sha256) throw new Error(`${path}: SHA-256 differs from components.json`);
    if (!path && o.download && asked.includes(SOURCE) && !source.from) await download(source, (path = join(o.download, file)));
    const size = path ? statSync(path).size : null;
    const link = source.from ? `${file}, made from [${source.from}]` : `[${file}]`;
    console.log(`| ${name} | ${version} | ${spdx.replaceAll('LicenseRef-', '')}${contains.length ? `; contains ${contains.join(', ')}` : ''} | ${number(sizes[name]!)} `
      + `| ${link}(${source.url}) | ${size === null ? 'not downloaded' : number(size)} | ${asked.join('; ') || 'nothing'} |`);
    if (!asked.includes(SOURCE)) continue;
    if (!path || !source.sha256) missing.push(file);
    if (!path) continue;
    needed.set(file, size!);
    if (!o.collect) continue;
    // GitHub renames release files with special characters.
    copyFileSync(path, join(o.collect, file.replaceAll('+', '_')));
    for (const patch of patches) copyFileSync(join(dirname(path), patch), join(o.collect, `${name}-${patch}`));
    for (const own of listed.patches) if (own.applies_to === name && own.path.endsWith('.patch')) copyFileSync(join(ROOT, own.path), join(o.collect, `${name}-${basename(own.path)}`));
  }
  for (const [name, what] of Object.entries(OURS)) console.log(`| ${what} | | generated | ${number(sizes[name]!)} | this repository | | nothing |`);
  console.log(`\nSource archives to offer: ${needed.size} files, ${number([...needed.values()].reduce((a, b) => a + b, 0))} bytes; not downloaded or without SHA-256: ${missing.join(', ') || 'none'}.`);
  if (o.collect && missing.length) throw new Error(`${o.collect} lacks source that the licences ask for: ${missing.join(', ')}`);
  return 0;
}

if (import.meta.main) await run(USAGE, main);
