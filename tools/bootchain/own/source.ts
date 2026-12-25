#!/usr/bin/env bun
// Makes the U-Boot source archive that may be published.
//
// It leaves out the files of source-removed.tsv and adds REMOVED.tsv, which names
// each of them. The rest is unchanged. It writes nothing if a file is left that is
// not text or that has a notice against redistribution. The same input gives the
// same bytes: bzip2, since its output does not depend on the version in use, and
// no times or owners.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, UsageError } from '../../image/args.ts';
import { byText } from '../../image/fsmap.ts';
import { readPacked, readTar } from '../../image/tar.ts';
import { isZip, readZip } from '../../image/zip.ts';

const USAGE = `source.ts uboot-src.zip OUT.tar.bz2
source.ts --find ARCHIVE    list what may not be published, and why`;

export const ORIGIN = 'uboot-src.zip';
const ORIGIN_SHA256 = 'd4233e9c0f3695b5adf2ec8bb385b9f0f8e4b2e87748704a22367511ecd8b0ec';
export const TOP = 'u-boot-2018.05-fc662c13f3fd-cut';
/** On text without comment marks and line breaks. */
const NOTICE = new RegExp(
  [
    'authori[sz]ed licen[sc]e from|proprietary software of|SPDX-License-Identifier: Intel\\b',
    'binary form,? without modification|reverse engineering, decompilation',
    'proprietary and confidential|(?:confidential|trade secret)s? (?:information|property)',
    'strictly prohibited|under (?:the terms of )?(?:a|an|your) (?:non-disclosure|licen[sc]e) agreement',
    '(?:must|may|shall|can) ?not be (?:copied|distributed|redistributed|disclosed|reproduced)\\b',
    'do not (?:re)?distribute|not for (?:re)?distribution|for internal use only',
  ].join('|'),
  'i',
);
/** Read by a person: the match does not restrict the file. */
export const REVIEWED: ReadonlyMap<string, string> = new Map([
  ['Licenses/OFL.txt', 'font licence: fonts stay under it'],
  ['Licenses/r8a779x_usb3.txt', 'licence text of removed firmware'],
  ['REMOVED.tsv', 'quotes the reasons'],
  ['drivers/video/sunxi/disp2/hdmi2/hdmi_core/api/hdmitx_dev.h', 'about a structure; the file is under GPL-2.0'],
  ['lib/bzip2/bzlib.c', 'about an error that cannot be reproduced'],
  ['scripts/dtc/dtc-lexer.lex.c_shipped', 'about a macro of flex'],
  ['scripts/kconfig/zconf.lex.c_shipped', 'about a macro of flex'],
]);

/** Of a link, `data` is where it points. */
export interface Entry { mode: number | 'link'; data: Buffer }
export type Files = Map<string, Entry>;

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const sorted = (files: Files): [string, Entry][] => [...files].sort(([a], [b]) => byText(a, b));
const belowTop = (name: string): string => name.slice(name.indexOf('/') + 1 || name.length);

/** Files below the top directory of a zip or tar archive. */
export function read(archive: string): Files {
  const data = readPacked(archive);
  const files: Files = new Map();
  if (isZip(data)) {
    for (const f of readZip(data)) files.set(belowTop(f.name), { mode: (f.mode & 0o170000) === 0o120000 ? 'link' : f.mode & 0o100 ? 0o755 : 0o644, data: f.data });
    return files;
  }
  for (const m of readTar(data)) {
    if (m.kind === 'symlink') files.set(belowTop(m.name), { mode: 'link', data: Buffer.from(m.target) });
    else if (m.kind === 'file') files.set(belowTop(m.name), { mode: m.mode, data: data.subarray(m.offset, m.offset + m.size) });
  }
  return files;
}

/** Why a file may not be published, or null. */
export function problem(data: Buffer): string | null {
  const text = data.toString('latin1');
  if (/[\0-\x08\x0e-\x1a\x1c-\x1f]/.test(text) || text.startsWith('%PDF')) return 'not text';
  const found = NOTICE.exec(text.replace(/[ \t-\r*/#;]+/g, ' '));
  return found && `notice: ${found[0]}`;
}

/** The files that may not be published, with the reason. */
export function find(files: Files): Map<string, string> {
  const found = new Map<string, string>();
  for (const [name, { mode, data }] of sorted(files)) {
    const why = mode === 'link' ? null : problem(data);
    if (why && !(REVIEWED.has(name) && why !== 'not text')) found.set(name, why);
  }
  return found;
}

/** Throws if `found` has a file. */
export function refuse(found: Map<string, string>): void {
  if (found.size) throw new Error(`may not be published:\n${[...found].map(([n, why]) => `  ${n}: ${why}`).join('\n')}`);
}

/** Leaves out what the table names and adds REMOVED.tsv. */
export function cut(files: Files, table: string): Files {
  const rows = table.split('\n').filter((line) => line && !line.startsWith('#')).slice(1);
  const rest: Files = new Map(files);
  const lines = [`# Left out of ${ORIGIN}, SHA-256 ${ORIGIN_SHA256}.`, 'file\tbytes\tsha256\treason'];
  for (const row of rows) {
    const [path, reason, ...more] = row.split('\t');
    if (!path || reason === undefined || more.length) throw new Error(`not "path, tab, reason": ${row}`);
    const names = [...rest.keys()].filter((n) => n === path || (path.endsWith('/') && n.startsWith(path)));
    if (!names.length) throw new Error(`${path}: not in the archive`);
    for (const name of names.sort(byText)) {
      const { data } = rest.get(name)!;
      rest.delete(name);
      lines.push(`${name}\t${data.length}\t${sha256(data)}\t${reason}`);
    }
  }
  return rest.set('REMOVED.tsv', { mode: 0o644, data: Buffer.from(`${lines.join('\n')}\n`) });
}

/** A header of POSIX ustar without owner or time. tools/image/tar.ts writes GNU's. */
function ustar(path: string, { mode, data }: Entry): Buffer {
  const h = Buffer.alloc(512);
  let name = Buffer.from(path);
  if (name.length > 100) {
    // The shortest prefix after which the rest fits, as in the published archives.
    const slash = name.indexOf(0x2f, name.length - 101);
    if (slash < 1 || slash > 155) throw new Error(`${path}: name too long`);
    name.copy(h, 345, 0, slash);
    name = name.subarray(slash + 1);
  }
  const link = mode === 'link';
  if (link && data.length > 100) throw new Error(`${path}: link too long`);
  const put = (value: number, at: number, digits: number): void => {
    h.write(value.toString(8).padStart(digits, '0'), at, 'latin1');
  };
  name.copy(h);
  put(link ? 0o777 : mode, 100, 7);
  put(0, 108, 7);
  put(0, 116, 7);
  put(link ? 0 : data.length, 124, 11);
  put(0, 136, 11);
  h.write(link ? '2' : '0', 156, 'latin1');
  if (link) data.copy(h, 157);
  h.write('ustar\x0000', 257, 'latin1');
  h.fill(0x20, 148, 156);
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0`, 148, 'latin1');
  return h;
}

export function write(files: Files, out: string, top: string = TOP): void {
  const pieces = sorted(files).flatMap(([name, entry]) => {
    const data = entry.mode === 'link' ? Buffer.alloc(0) : entry.data;
    return [ustar(`${top}/${name}`, entry), data, Buffer.alloc(-data.length & 511)];
  });
  const size = pieces.reduce((n, p) => n + p.length, 0);
  // Two empty blocks end it, and it is filled up to a record of 20 blocks.
  const tar = Buffer.concat([...pieces, Buffer.alloc(Math.ceil((size + 1024) / 10_240) * 10_240 - size)]);
  const packed = Bun.spawnSync(['bzip2', '-9c'], { stdin: tar, maxBuffer: 4e9, timeout: 120_000, killSignal: 'SIGKILL' });
  if (!packed.success) throw new Error(`bzip2: ${packed.stderr}`);
  writeFileSync(`${out}.part`, packed.stdout);
  renameSync(`${out}.part`, out);
}

/** Makes `out` from the original archive. */
export function make(original: string, out: string): void {
  if (sha256(readFileSync(original)) !== ORIGIN_SHA256) throw new Error(`${original} is not ${ORIGIN} with SHA-256 ${ORIGIN_SHA256}`);
  const files = cut(read(original), readFileSync(join(import.meta.dir, 'source-removed.tsv'), 'utf8'));
  refuse(find(files));
  write(files, out);
}

function main(args: string[]): number {
  const [first, second] = args;
  if (first === undefined || second === undefined || args.length !== 2) throw new UsageError('needed: two arguments');
  if (first === '--find') for (const [name, why] of find(read(second))) console.log(`${name}\t${why}`);
  else make(first, second);
  return 0;
}

if (import.meta.main) await run(USAGE, main);
