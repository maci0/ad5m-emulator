#!/usr/bin/env bun
// Lists every source file in the published loader and U-Boot with its licence.
//
// The compile units come from the debug information of the linked U-Boot, the
// headers, and other files that they include, from the dependency files of those
// units. A file without a notice of its own is marked: Licenses/README puts it
// under GPL-2.0. Ends with 1 when a file must not be there (lib/openssl, or one
// of the files that source.ts leaves out), or has a notice that notices.ts does
// not know.
// SPDX-License-Identifier: GPL-2.0-or-later

import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { run, UsageError } from '../../image/args.ts';
import { isFile } from '../../image/archives.ts';
import { byText } from '../../image/fsmap.ts';
import { licence } from './notices.ts';

const USAGE = 'licences.ts U_BOOT_TREE READELF OUT.md';
const SOURCE = 'https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/';
const BANNED = /^(lib\/openssl\/|drivers\/smc\/smc_helps|cmd\/sunxi_dma\.c|board\/sunxi\/sunxi_chall)/;

/** The names of the compile units of a program, as its debug information has them. */
export function unitNames(program: string, readelf: string): Set<string> {
  const { success, stdout, stderr } = Bun.spawnSync([readelf, '--debug-dump=info', '--dwarf-depth=1', program], { timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 4e9 });
  if (!success) throw new Error(`${readelf}: ${stderr}`);
  return new Set([...stdout.toString().matchAll(/DW_AT_name +:(?: \(.*?\):)? (.*?) *$/gm)].map((m) => m[1]!));
}

/** Throws unless each of `names` is a file in the tree. */
export function needFiles(tree: string, names: Iterable<string>): void {
  const missing = [...names].filter((n) => !isFile(join(tree, n)));
  if (missing.length) throw new Error(`not in the tree: ${missing.join(', ')}`);
}

function units(tree: string, readelf: string): string[] {
  const found = new Set([...unitNames(join(tree, 'u-boot'), readelf)].map((n) => n.replaceAll(`${tree}/`, '')));
  needFiles(tree, found);
  return [...found].sort(byText);
}

export function included(tree: string, sources: readonly string[]): string[] {
  const found = new Set<string>();
  const top = realpathSync(tree);
  for (const name of sources) {
    const dep = join(tree, dirname(name), `.${basename(name, extname(name))}.o.cmd`);
    if (!existsSync(dep)) throw new Error(`no ${dep}`);
    for (const [word] of readFileSync(dep, 'utf8').matchAll(/[^\s()\\]+\.(?:h|c|S|inc)\b/g)) {
      const path = word.replaceAll(`${tree}/`, '');
      // Generated from the configuration, or from the compiler.
      const made = path.split('/').includes('generated') || word.includes('config');
      if (path.startsWith('/') || (made && !word.includes('include/configs'))) continue;
      if (isFile(join(tree, path))) found.add(relative(top, realpathSync(join(tree, path))));
    }
  }
  for (const name of sources) found.delete(name);
  return [...found].sort(byText);
}

/** Written for the files in `own`, the directory of our loader. */
export function page(tree: string, sources: readonly string[], others: readonly string[], own: string): string {
  const count = new Map<string, [sources: number, others: number]>();
  const rows = (names: readonly string[], kind: 0 | 1): string[] => [
    '| File | Licence |',
    '|---|---|',
    ...names.map((name) => {
      const text = licence(join(tree, name));
      if (!count.has(text)) count.set(text, [0, 0]);
      count.get(text)![kind]++;
      return `| [${name}](${SOURCE}${name}) | ${text} |`;
    }),
  ];
  const [first, second] = [rows(sources, 0), rows(others, 1)];
  const ours = [...readdirSync(own).sort(byText).filter((n) => /\.(S|c|ld)$/.test(n)), 'ad5m.dts', 'env.txt', 'u-boot.patch'];
  return `${[
    '# Source files of the published boot area',
    '',
    'Written by `tools/bootchain/own/licences.ts` during the build. The U-Boot',
    'files are links to the unchanged source at commit `fc662c13f3fd`; the',
    'changes are in `u-boot.patch`.',
    '',
    '| Licence | Sources | Headers and other included files |',
    '|---|---|---|',
    ...[...count].sort(([, a], [, b]) => b[0] + b[1] - a[0] - a[1]).map(([name, n]) => `| ${name} | ${n[0]} | ${n[1]} |`),
    '',
    '## Ours',
    '',
    '| File | Licence |',
    '|---|---|',
    ...ours.map((n) => `| [${n}](../tools/bootchain/own/${n}) | ${n.endsWith('.patch') ? 'GPL-2.0, changes to U-Boot' : 'GPL-2.0-or-later'} |`),
    '',
    '## U-Boot sources',
    '',
    ...first,
    '',
    '## U-Boot headers and other included files',
    '',
    ...second,
  ].join('\n')}\n`;
}

function main(args: string[]): number {
  const [tree, readelf, out] = args;
  if (tree === undefined || readelf === undefined || out === undefined || args.length !== 3) throw new UsageError('needed: three arguments');
  const sources = units(tree, readelf);
  const others = included(tree, sources);
  const bad = [...sources, ...others].filter((n) => BANNED.test(n));
  if (bad.length) throw new Error(`must not be linked: ${bad.join(', ')}`);
  writeFileSync(out, page(tree, sources, others, import.meta.dir));
  return 0;
}

if (import.meta.main) await run(USAGE, main);
