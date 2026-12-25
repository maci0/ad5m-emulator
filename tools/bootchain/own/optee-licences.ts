#!/usr/bin/env bun
// Lists every source file in the published OP-TEE with its licence.
//
// The compile units come from the debug information of the two linked programs,
// the headers and other files that they include from the dependency files of
// those units, the standby code from its own source directory. A file that
// differs from the archive, or is not in it, was changed or written by the
// reconstruction in ad5m-decomp.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { run, UsageError } from '../../image/args.ts';
import { byText } from '../../image/fsmap.ts';
import { needFiles, unitNames } from './licences.ts';
import { licence, NO_NOTICE } from './notices.ts';
import { read } from './source.ts';

const USAGE = `optee-licences.ts ARCHIVE BUILD READELF OUT.md
    ARCHIVE is the archive of optee_os 3.7.0, BUILD the output directory of
    optee.sh`;
const RECONSTRUCTION = 'https://github.com/maci0/ad5m-decomp/tree/ae6640a3bdf45433b723dfb6fa3a4b0652950b20/vendor/optee';
/** LICENSE in the archive: "Unless otherwise stated". */
const UPSTREAM_DEFAULT = 'BSD-2-Clause, no notice in the file';
/** The answer of 2026-12-25 in docs/provenance.md. */
const OWNER = 'BSD-2-Clause, by the owner of the reconstruction';
/** They belong to lib1funcs.S of U-Boot 2018.05: its headers, linker script and the change to it. */
const RUNTIME = 'GPL-2.0+, belongs to lib1funcs.S';
/** Patches 0001, 0002 and 0019 there are later commits of optee_os. */
const LATER = /\/sm[234][-\w]*\.[ch]$/;

function units(tree: string, program: string, readelf: string): string[] {
  // The other two are made during the build: the program loader as numbers, and
  // the public key of the test key in keys/.
  const found = [...unitNames(program, readelf)].filter((n) => !n.startsWith('/'));
  needFiles(tree, found);
  return found;
}

function included(tree: string, build: string, sources: ReadonlySet<string>): string[] {
  const deps = new Map<string, Set<string>>();
  for (const dep of new Bun.Glob('**/.*.o.d').scanSync({ cwd: build, dot: true })) {
    const [, source, ...words] = readFileSync(join(build, dep), 'utf8').replaceAll('\\\n', ' ').split(/\s+/).filter(Boolean);
    if (source === undefined) continue;
    if (!deps.has(source)) deps.set(source, new Set());
    for (const w of words) if (!w.startsWith('/')) deps.get(source)!.add(w);
  }
  const missing = [...sources].filter((s) => !deps.has(s));
  if (missing.length) throw new Error(`no dependency file: ${missing.join(', ')}`);
  const top = realpathSync(tree);
  return [...sources].flatMap((s) => [...deps.get(s)!]).map((h) => relative(top, realpathSync(join(tree, h))));
}

function main(args: string[]): number {
  const [archive, dir, readelf, out] = args;
  if (archive === undefined || dir === undefined || readelf === undefined || out === undefined || args.length !== 4) throw new UsageError('needed: four arguments');
  const build = resolve(dir);
  const [tree, standby] = [join(build, 'source-tree'), join(build, 'standby-build/source')];
  const sources = new Set([...units(tree, join(build, 'artifacts/tee.elf'), readelf), ...units(tree, join(build, 'build/ldelf/ldelf.elf'), readelf)]);
  const names = [...new Set([...sources, ...included(tree, join(build, 'build'), sources)])].sort(byText);
  const upstream = read(archive);
  const rows = names.map((name) => {
    const text = licence(join(tree, name));
    const before = upstream.get(name);
    if (!before) return [name, LATER.test(name) ? 'optee_os, later commit' : 'reconstruction', text === NO_NOTICE ? OWNER : text];
    const same = before.data.equals(readFileSync(join(tree, name)));
    return [name, same ? 'optee_os' : 'optee_os, changed', text === NO_NOTICE ? UPSTREAM_DEFAULT : text];
  });
  // In the order of a walk: by the parts of the path.
  const parts = (path: string): string => path.replaceAll('/', '\0');
  for (const name of [...new Bun.Glob('**').scanSync({ cwd: standby, dot: true })].sort((a, b) => byText(parts(a), parts(b)))) {
    if (['README.md', 'COPYING'].includes(basename(name))) continue;
    const text = licence(join(standby, name));
    rows.push([`standby-src/${name}`, 'reconstruction', text !== NO_NOTICE ? text : name.split('/').includes('runtime') ? RUNTIME : OWNER]);
  }
  const count = new Map<string, number>();
  for (const [, origin, text] of rows) count.set(`| ${text} | ${origin} |`, (count.get(`| ${text} | ${origin} |`) ?? 0) + 1);
  const lines = [
    '',
    '## OP-TEE',
    '',
    'Written by `tools/bootchain/own/optee-licences.ts`. optee_os 3.7.0 with the',
    `[patches and files of ad5m-decomp](${RECONSTRUCTION}). Those were rewritten`,
    'from the program in the printer until the result was the same, byte for byte.',
    'A licence line in these files comes from the owner of that repository, not from',
    'Allwinner; so does BSD-2-Clause for the files without a line. Each file stays',
    'under its own licence. GPL-2.0-or-later is `lib1funcs.S` of U-Boot in the standby',
    'code, a program of its own that OP-TEE copies to SRAM. The complete source goes',
    'with the release.',
    '',
    '| Licence | From | Files |',
    '|---|---|---|',
    ...[...count].sort(([, a], [, b]) => b - a).map(([key, n]) => `${key} ${n} |`),
    '',
    '| File | From | Licence |',
    '|---|---|---|',
    ...rows.map((row) => `| ${row.join(' | ')} |`),
  ];
  writeFileSync(out, `${lines.join('\n')}\n`);
  return 0;
}

if (import.meta.main) await run(USAGE, main);
