#!/usr/bin/env bun
// Lists the notices of the files that are compiled into one build of QEMU.
//
// `files` runs in the build directory's own records: the objects behind the
// targets, and the sources and headers that ninja noted for them. Names are
// those in the source tree. Files that the build itself makes and those of the
// compiler and of other libraries are left out; these libraries have their own
// entries on the licence page.
//
// `text` writes each licence text that has to go with a binary once, as it is in
// the files, and below it the copyright lines and files under it. The GNU
// licences are not repeated; COPYING and COPYING.LIB have them. The list names
// the SHA-256 of the programs it belongs to. A file with an unknown notice, or
// one that is not in the tree, is an error.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { licence, NO_NOTICE } from '../bootchain/own/notices.ts';
import { run, UsageError } from './args.ts';
import { sha256File } from './build-disk.ts';
import { byText } from './fsmap.ts';
import { writeAll } from './tar.ts';

/** It has an entry of its own, with its texts. */
const OTHER_ENTRY = 'subprojects/dtc/';
const PUBLIC_DOMAIN = 'public domain';
/** The name, start and end of each licence text that has to go with a binary. */
const TEXTS: readonly [name: string, start: string, end: RegExp][] = [
  ['MIT', 'Permission is hereby granted, free of charge', /DEALINGS\s+IN\s+THE\s+SOFTWARE\./i],
  ['ISC', 'Permission to use, copy, modify,? and(?:/or)? distribute', /PERFORMANCE\s+OF\s+THIS\s+SOFTWARE\./i],
  ['BSD', 'Redistribution and use in source and binary forms', /SUCH\s+DAMAGE\.|DEALINGS\s+IN\s+THE\s+SOFTWARE\./i],
  ['SoftFloat-2a', 'This (?:C|header|source) [\\w ]{0,20}is part of the SoftFloat', /this\s+code\s+that\s+are\s+retained\./i],
  ['FSFAP', 'Copying and distribution of this file, with or without modification', /notice\s+are\s+preserved\./i],
  // What the author says about it can stand anywhere, so all of the comment.
  [PUBLIC_DOMAIN, '^(?=.*\\bpublic domain\\b)', /$/],
];
const START = new RegExp(TEXTS.map(([, start]) => `(${start})`).join('|'), 'gi');
const SPDX = /SPDX-License-Identifier:\s*([^\n]*)/;
const GNU = /\b(?:A?L?GPL)\b|GNU (?:Lesser |Library )?General Public/i;
const COMMENT = /\/\*.*?\*\/|<!--.*?-->|(?:^[ \t]*\/\/[^\n]*\n)+|(?:^#(?![ \t]*(?:include|define|if|ifdef|ifndef|else|elif|endif|undef|pragma|error|warning)\b)[^\n]*\n)+/gms;
const COPYRIGHT = /^[^\p{L}\p{N}_]*(?:copyright\b(?! (?:notice|holder|law|info))|\(c\) |©)|copyright (?:\(c\)|\d{4})/iu;
/** Without a name behind the years, or in the middle of a list. */
const WRAPS = /(?:,|&|\band|\bby|-|^[^\p{L}\p{N}_]*(?:\(c\) *)?copyright(?: *\(c\))?[\d ,-]*)$/iu;

function ninja(build: string, ...args: string[]): string[] {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['ninja', '-C', build, '-t', ...args], { timeout: 60_000, env: process.env });
  if (exitCode !== 0) throw new Error(`ninja -t ${args.join(' ')} in ${build}: ${stderr.toString() || 'no answer in 60 s'}`);
  return stdout.toString().split('\n');
}

/** The name in the source tree: /src in a container, else the directory that qemu-prepare.sh makes. */
function inTree(path: string): string | null {
  const full = posix.resolve('/obj', path);
  return (/\/qemu\/overlay\/(.*)/.exec(full) ?? /^\/src\/(.*)/.exec(full) ?? /\/qemu-\d[\d.]*\/(.+)/.exec(full))?.[1] ?? null;
}

export function compiled(build: string, targets: readonly string[]): string[] {
  const inputs = new Set(ninja(build, 'inputs', ...targets).map((i) => i.trim()));
  const objects = new Set([...inputs].filter((i) => /\.(?:o|obj)$/.test(i)));
  if (!objects.size) throw new Error(`no objects for ${targets.join(' ')}`);
  // Descriptions for gdb are in the program as they are.
  const found = new Set([...inputs].filter((i) => i.endsWith('.xml')));
  const noted = new Set<string>();
  let current = '';
  for (const line of ninja(build, 'deps')) {
    if (line && !line.startsWith(' ')) {
      current = line.split(': #deps')[0]!;
    } else if (line.trim() && objects.has(current)) {
      found.add(line.trim());
      noted.add(current);
    }
  }
  const without = [...objects].filter((o) => !noted.has(o)).sort(byText);
  if (without.length) throw new Error(`no record of ${without.length} objects, first ${without[0]}: build first`);
  const names = [...new Set([...found].map(inTree).filter((n) => n !== null))].sort(byText);
  if (!names.length) throw new Error(`no file of the source tree in the records of ${build}`);
  return names;
}

const expandTabs = (line: string): string => line.split('\t').reduce((out, part) => out.padEnd((Math.floor(out.length / 8) + 1) * 8) + part);

/** The lines of a comment without its marks. */
const plain = (comment: string): string[] =>
  comment.replace(/^\s*(?:\/\*+|<!--)|(?:\*+\/|-->)\s*$/g, '').split('\n').map((line) =>
    expandTabs(line).replace(/^[ \t]*(?:\*+(?![\p{L}\p{N}_])|\/\/+|#+)?/u, '').trimEnd().replace(/^ /, ''));

/** The copyright lines, joined where they wrap. */
const holders = (lines: readonly string[]): string[] => lines.flatMap((line, i) => {
  if (!COPYRIGHT.test(line)) return [];
  let note = line.trim();
  for (const more of lines.slice(i + 1, i + 4)) {
    if (!more.trim() || COPYRIGHT.test(more) || !WRAPS.test(note)) break;
    note += ` ${more.trim()}`;
  }
  return [note.replace(/\s+/g, ' ')];
});

/** The licence text: without the names above it, blank lines single, no common indent. */
function paragraphs(text: string): string {
  const [first = '', ...rest] = text.split('\n').filter((line) => !SPDX.test(line));
  const cut = Math.min(...rest.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length));
  return [first.trimStart(), ...rest.map((line) => line.slice(cut))].join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

interface FileNotices {
  texts: [name: string, text: string][];
  /** Permissive SPDX names. */
  names: string[];
  /** Copyright lines. */
  holds: string[];
}

function ofFile(path: string): FileNotices {
  const content = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  const texts: FileNotices['texts'] = [];
  const names: string[] = [];
  const holds = new Set<string>();
  for (const [comment] of content.matchAll(COMMENT)) {
    const block = plain(comment);
    const whole = block.join('\n');
    for (const line of holders(block)) holds.add(line);
    const spdx = SPDX.exec(whole)?.[1];
    if (spdx !== undefined && !GNU.test(spdx)) names.push(spdx.replace(/^[ */]+|[ */]+$/g, ''));
    // Words can stand on two lines, and a file can hold more than one text.
    for (const m of whole.replace(/\s/g, ' ').matchAll(START)) {
      const [name, , end] = TEXTS[m.slice(1).findIndex((group) => group !== undefined)]!;
      if (name === PUBLIC_DOMAIN && texts.length) continue;
      const behind = m.index + m[0].length;
      const last = end.exec(whole.slice(behind));
      if (!last) throw new Error(`${path}: no end of the ${name} text`);
      const text = paragraphs(whole.slice(m.index, behind + last.index + last[0].length));
      texts.push([name !== 'BSD' ? name : /Neither\s+the\s+name/.test(text) ? 'BSD-3-Clause' : 'BSD-2-Clause', text]);
    }
  }
  const known = licence(path);
  if (!texts.length && !names.length && !GNU.test(known) && known !== NO_NOTICE) throw new Error(`${path}: ${known}, but no text found`);
  return { texts, names, holds: [...holds] };
}

/** Equal for texts that differ in line breaks, bullets and the kind of file only. */
const keyOf = (text: string): string =>
  text.replace(/^This C (?:header file|source file|source fragment)/, 'This C file').replace(/[^\p{L}\p{N}_]+/gu, ' ').trim().toLowerCase();

function byList(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = byText(a[i]!, b[i]!);
    if (order) return order;
  }
  return a.length - b.length;
}

interface Row { file: string; holds: string[] }
interface Group { name: string; key: string; text: string; rows: Row[] }

export function textOf(tree: string, files: readonly string[], title: string, programs: readonly string[]): string {
  const groups = new Map<string, Group>();
  const onlyNamed = new Map<string, Row[]>();
  let count = 0;
  for (const file of files) {
    if (file.startsWith(OTHER_ENTRY)) continue;
    const { texts, names, holds } = ofFile(join(tree, file));
    const row = { file, holds };
    if (texts.length || names.length) count++;
    for (const [name, text] of texts) {
      const key = keyOf(text);
      const group = groups.get(`${name}\0${key}`) ?? { name, key, text, rows: [] };
      groups.set(`${name}\0${key}`, group);
      if (group.rows.at(-1)?.file !== file) group.rows.push(row);
    }
    if (names.length && !texts.length) onlyNamed.set(names[0]!, [...(onlyNamed.get(names[0]!) ?? []), row]);
  }
  // A file with the SPDX name alone means the text without another name in it.
  for (const [name, rows] of onlyNamed) {
    const fits = [...groups.values()].filter((g) => g.name === name && (name !== 'BSD-3-Clause' || g.key.includes('name of the copyright holder')));
    if (!fits.length) throw new Error(`${rows[0]!.file}: no text for ${name}`);
    fits.reduce((most, g) => (g.rows.length > most.rows.length ? g : most)).rows.push(...rows);
  }
  if (!count) throw new Error('no notices found');
  const out = [title, '='.repeat(title.length), '', `\
QEMU as a whole is under the GNU General Public License, version 2. ${count} of the
${files.length} files that are compiled into this program have a licence that asks for its
notice to go with the program. Each text stands here once, as in the source,
with the copyright lines and files under it. The source archive has all files.`, '', 'The program files, with their SHA-256:',
  ...programs.map((p) => `    ${basename(p)} ${sha256File(p)}`), ''];
  [...groups.values()].sort((a, b) => b.rows.length - a.rows.length || byList([a.name, a.key], [b.name, b.key])).forEach(({ name, text, rows }, i) => {
    const head = `${i + 1}. ${name}, ${rows.length} file${rows.length > 1 ? 's' : ''}`;
    out.push('', head, '-'.repeat(head.length), '', text, '');
    const same = new Map<string, Row & { files: string[] }>();
    for (const row of [...rows].sort((a, b) => byText(a.file, b.file))) {
      const key = row.holds.join('\n');
      const known = same.get(key);
      if (known) known.files.push(row.file);
      else same.set(key, { ...row, files: [row.file] });
    }
    const order = ({ holds }: Row): string[] => (holds.length ? holds.map((h) => h.toLowerCase()) : ['~']);
    for (const { holds, files: under } of [...same.values()].sort((a, b) => byList(order(a), order(b)) || byList(a.files, b.files))) {
      out.push(...(holds.length ? holds : ['No copyright line in the file:']), ...under.map((n) => `    ${n}`), '');
    }
  });
  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}

const USAGE = `Usage:
  bun tools/image/qemu-notices.ts files BUILD_DIR TARGET... > LIST
  bun tools/image/qemu-notices.ts text SOURCE_TREE LIST TITLE PROGRAM... > NOTICES.txt`;

function main([command, ...args]: string[]): number {
  const [first, second, title, ...programs] = args;
  let text;
  if (command === 'files' && first && second) text = `${compiled(first, args.slice(1)).join('\n')}\n`;
  else if (command === 'text' && first && second && title && programs.length) text = textOf(first, readFileSync(second, 'utf8').split(/\s+/).filter(Boolean), title, programs);
  else throw new UsageError('files or text, with its arguments');
  writeAll(1, Buffer.from(text));
  return 0;
}

if (import.meta.main) await run(USAGE, main);
