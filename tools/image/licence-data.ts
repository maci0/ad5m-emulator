#!/usr/bin/env bun
// Writes the data of the licence page: web/src/licences/{data.json,texts/}.
//
// The base pack part comes from components.json and the licence texts in
// rootfs.tar. The boot area, both builds of QEMU, the parts of the page and
// those of the executable for Linux come from licence-sources.json, their texts
// from the source archives, which are checked by SHA-256, and from web/.
// Copyright lines are read from the licence texts and from the source files
// named in licence-sources.json. A component without licence text or copyright
// line is an error.
// SPDX-License-Identifier: GPL-2.0-or-later

import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Component, Group, LicenceData } from '../../web/src/licences/render.ts';
import { decode, download, findArchive, isFile, nameOf, readMembers, type Source } from './archives.ts';
import { options, run } from './args.ts';
import { sha256File } from './build-disk.ts';
import { byText } from './fsmap.ts';
import { readPacked, readTar } from './tar.ts';

const ROOT = join(import.meta.dir, '../..');
const LICENCE_DIR = 'usr/share/licenses/';
export const HAND = join(import.meta.dir, 'licence-sources.json');
/** Groups of licence-sources.json that are not in components.json. */
const HAND_GROUPS = ['boot', 'qemu', 'native', 'native-port', 'page', 'local', 'forge-x'] as const satisfies Group[];
/** SPDX name of the notice of SQLite, whose author disclaims copyright. */
const BLESSING = 'blessing';

interface Cut { from: string; to: string }
/** A licence text: `member` of the source archive or `path` here. */
interface Text extends Partial<Cut> { name: string; member?: string; path?: string; /** A file that the patch at `path` adds. */ file?: string; /** Names the holders of the files of one component itself. */ list?: boolean }
interface Extra extends Pick<Component, 'note' | 'modules' | 'package' | 'systems'> { copyright?: string[]; copyright_from?: string[]; texts?: Text[]; offer?: boolean }
export interface Entry { version: string; spdx: string; source: Source; contains?: string[]; buildroot_patches?: string[] }
type Hand = Record<(typeof HAND_GROUPS)[number], Record<string, Entry & Extra>> & { pack: Record<string, Extra>; credits: LicenceData['credits'] };
export interface Listed { components: Record<string, Entry>; patches: { path: string; applies_to: string; change?: string }[] }

export const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

const NOTICE = /(?:copyright|\(c\)|©).*/i;
/** Sentences about copyright, and the holder of the GNU licence texts themselves. */
const NOT_A_HOLDER = /copyright (?:treaty|notice|law|holder)|Free Software Foundation/i;
const GOES_ON = /(?:,|&|\b(?:and|by|of|University|\d{4}))$/;
const BEHIND = /[.;,]? All\b|,? and are\b|,? and (?:is )?licensed\b| It is licensed\b| Distributed under\b|\\n| or$|"/;

/** The copyright lines of a text, joined where they wrap. `all`: also those without a year, and of the Free Software Foundation. */
export function notices(text: string, all = false): string[] {
  const lines = text.split('\n').map((line) => line.replace(/^[\s/*#;."]+|[\s*/]+$/g, ''));
  const found = lines.flatMap((line, i) => {
    let note = NOTICE.exec(line)?.[0];
    if (note === undefined) return [];
    for (const more of lines.slice(i + 1, i + 4)) {
      if (!more || !GOES_ON.test(note) || /^(?:copyright|\(c\)|©)/i.test(more)) break;
      note += ` ${more}`;
    }
    note = note.replace(/\s+/g, ' ');
    // The innermost notice, for sentences that quote one.
    const lower = note.toLowerCase();
    note = note.slice(Math.max(0, ...['copyright (c)', 'copyright ©', 'copyright 2'].map((mark) => lower.lastIndexOf(mark))));
    // A font under the OFL: the reserved name is part of its notice.
    note = /^.*with Reserved Font Names? "[^"]+"/.exec(note)?.[0] ?? note.split(BEHIND)[0]!.replace(/^[ '#]+|[ '#]+$/g, '');
    return /(?:19|20)\d\d/.test(note) || (all && /^copyright \(c\) /i.test(note)) ? [note] : [];
  });
  return [...new Set(found)].filter((note) => all || !NOT_A_HOLDER.test(note));
}

/** The content of a file that the patch adds. */
function addedFile(patch: string, name: string): string {
  const [, body] = patch.split(`--- /dev/null\n+++ b/${name}\n@@ `);
  const added = body && /^.*\n((?:\+.*\n)+)/.exec(body)?.[1];
  if (!added) throw new Error(`the patch does not add ${name}`);
  return added.replace(/^\+/gm, '');
}

/** The text from the line with `from` to the line with `to`. */
export function cut(text: string, { from, to }: Cut, name: string): string {
  const lines = text.split('\n');
  const first = lines.findIndex((line) => line.includes(from));
  const last = lines.findIndex((line, i) => i >= first && line.includes(to));
  if (first < 0 || last < 0) throw new Error(`${name}: cannot find '${from}' to '${to}'`);
  return `${lines.slice(first, last + 1).join('\n')}\n`;
}

/** Collects the texts of the components and the archives they come from. */
export class Builder {
  /** Content by file name. */
  readonly texts = new Map<string, string>();
  private readonly used = new Map<string, string>();

  constructor(private readonly sources: readonly string[], private readonly downloads?: string) {}

  async archive(source: Source): Promise<string> {
    const name = nameOf(source);
    const known = this.used.get(name);
    if (known) return known;
    let path = findArchive(name, this.sources);
    if (!path && this.downloads && !source.from) await download(source, (path = join(this.downloads, name)));
    if (!path) throw new Error(`source archive ${name} not found`);
    const digest = sha256File(path);
    if (digest !== source.sha256) throw new Error(`${path}: SHA-256 ${digest}, expected ${source.sha256}`);
    this.used.set(name, path);
    return path;
  }

  text(name: string, content: string): { name: string; file: string } {
    if (content.trim().length < 100) throw new Error(`licence text ${name} is empty or too short`);
    if (/^\+?(?:diff --git |@@ |\+\+\+ )/m.test(content)) throw new Error(`licence text ${name} holds lines of a patch`);
    const file = `${new Bun.CryptoHasher('sha256').update(content).digest('hex').slice(0, 16)}.txt`;
    this.texts.set(file, content);
    return { name, file };
  }
}

/** Component, then name of the text. */
function rootfsTexts(path: string): Map<string, Map<string, string>> {
  const texts = new Map<string, Map<string, string>>();
  const tar = readPacked(path);
  for (const { name, kind, offset, size } of readTar(tar)) {
    const at = name.indexOf(LICENCE_DIR);
    if (at < 0 || kind !== 'file') continue;
    const [component = '', ...rest] = name.slice(at + LICENCE_DIR.length).split('/');
    const of = texts.get(component) ?? new Map<string, string>();
    texts.set(component, of.set(rest.join('/'), decode(tar.subarray(offset, offset + size))));
  }
  return texts;
}

const onlyIn = (a: Iterable<string>, b: ReadonlySet<string>): string[] => [...a].filter((n) => !b.has(n)).sort(byText);

async function build(rootfs: string, components: string, hand: Hand, builder: Builder): Promise<LicenceData> {
  const { components: pack, patches } = readJson<Listed>(components);
  const gone = patches.filter((p) => p.change !== undefined && !isFile(join(ROOT, p.path)));
  if (gone.length) throw new Error(`not in this repository: ${gone.map((p) => p.path).join(', ')}`);
  const inRootfs = rootfsTexts(rootfs);
  const packed = new Set(Object.keys(pack));
  const differ = [...onlyIn(inRootfs.keys(), packed), ...onlyIn(packed, new Set(inRootfs.keys()))].sort(byText);
  if (differ.length) throw new Error(`texts and components differ: ${differ.join(', ')}`);
  const unknown = onlyIn(Object.keys(hand.pack), packed);
  if (unknown.length) throw new Error(`licence-sources.json names unknown components: ${unknown.join(', ')}`);

  const entries: { group: Group; name: string; entry: Entry; extra: Extra }[] = [
    ...[...packed].sort(byText).map((name) => ({ group: 'pack' as const, name, entry: pack[name]!, extra: hand.pack[name] ?? {} })),
    ...HAND_GROUPS.flatMap((group) => Object.entries(hand[group]).map(([name, entry]) => ({ group, name, entry, extra: entry }))),
  ];
  const wanted = new Map<string, Set<string>>();
  for (const { entry, extra } of entries) {
    const members = [...(extra.copyright_from ?? []), ...(extra.texts ?? []).flatMap((t) => t.member ?? [])];
    if (!members.length && !extra.offer) continue;
    const path = await builder.archive(entry.source);
    if (members.length) wanted.set(path, new Set([...(wanted.get(path) ?? []), ...members]));
  }
  // Three at a time, since some archives are large.
  const read = new Map<string, Map<string, string>>();
  const queue = [...wanted];
  await Promise.all([0, 1, 2].map(async () => {
    for (let job = queue.shift(); job; job = queue.shift()) read.set(job[0], await readMembers(job[0], [...job[1]]));
  }));

  const rows: Component[] = [];
  for (const { group, name, entry, extra } of entries) {
    const { source } = entry;
    const member = async (file: string): Promise<string> => read.get(await builder.archive(source))!.get(file)!;
    const texts = new Map(group === 'pack' ? [...inRootfs.get(name)!].sort(([a], [b]) => byText(a, b)) : []);
    for (const part of extra.texts ?? []) {
      let content = part.member ? await member(part.member) : decode(readFileSync(join(ROOT, part.path!)));
      if (part.file) content = addedFile(content, part.file);
      texts.set(part.name, part.from ? cut(content, { from: part.from, to: part.to! }, name) : content);
    }
    const lists = new Set((extra.texts ?? []).filter((t) => t.list).map((t) => t.name));
    const lines = new Set(extra.copyright);
    for (const [textName, text] of texts) if (!lists.has(textName)) for (const line of notices(text)) lines.add(line);
    for (const file of extra.copyright_from ?? []) for (const line of notices(await member(file), true)) lines.add(line);
    if (!lines.size && !entry.spdx.includes('public-domain') && entry.spdx !== BLESSING) throw new Error(`${name}: no copyright line`);
    // The licences ask to say that a file was changed.
    const changes = patches.flatMap((p) => (group === 'pack' && p.change !== undefined && p.applies_to.split(':')[0] === name ? [{ what: p.change, path: p.path }] : []));
    const { url, file, sha256, from, from_sha256, path } = source;
    const { note, modules, package: npm, systems } = extra;
    // JSON leaves out what is undefined.
    rows.push({
      group, name,
      version: entry.version,
      licence: entry.spdx.replaceAll('LicenseRef-', ''),
      contains: entry.contains ?? [],
      copyright: [...lines],
      source: { url, file, sha256, from, from_sha256, path },
      texts: [...texts].map(([textName, text]) => builder.text(textName, text)),
      note, modules, package: npm, systems,
      patches: entry.buildroot_patches?.length || undefined,
      changes: changes.length ? changes : undefined,
    });
  }
  const names = new Set(rows.map((c) => c.name));
  for (const { component } of hand.credits) if (!names.has(component)) throw new Error(`credit for unknown component ${component}`);
  return { credits: hand.credits, components: rows };
}

const USAGE = `Usage: bun tools/image/licence-data.ts --rootfs rootfs.tar --components tools/rootfs/components.json --sources DIR [--sources DIR]...

  --check         compare with the files in web/src/licences instead of writing
  --collect DIR   copy the archives marked "offer", for packs.ts stage
  --download DIR  load archives that are in no --sources directory into DIR
  --hand FILE     instead of licence-sources.json
  --out DIR       instead of web/src/licences`;

async function main(args: string[]): Promise<number> {
  const o = options(args, {
    rootfs: { type: 'string' }, components: { type: 'string' }, sources: { type: 'string', multiple: true }, hand: { type: 'string', default: HAND },
    out: { type: 'string', default: join(ROOT, 'web/src/licences') }, check: { type: 'boolean' }, collect: { type: 'string' }, download: { type: 'string' },
  }, ['rootfs', 'components', 'sources']);
  const hand = readJson<Hand>(o.hand);
  const builder = new Builder(o.sources!, o.download);
  const data = await build(o.rootfs!, o.components!, hand, builder);
  const files = new Map([['data.json', `${JSON.stringify(data, null, 1)}\n`], ...[...builder.texts].map(([name, text]) => [`texts/${name}`, text] as const)]);
  const texts = join(o.out, 'texts');
  if (!o.check) mkdirSync(texts, { recursive: true });
  const present = ['data.json', ...readdirSync(texts).map((n) => `texts/${n}`)].filter((n) => isFile(join(o.out, n)));
  if (o.check) {
    const stale = [...new Set([...present, ...files.keys()])].sort(byText).filter((n) => !present.includes(n) || readFileSync(join(o.out, n), 'utf8') !== files.get(n));
    if (stale.length) throw new Error(`out of date: ${stale.join(', ')}`);
  } else {
    for (const [name, text] of files) writeFileSync(join(o.out, name), text);
    for (const name of present) if (!files.has(name)) rmSync(join(o.out, name));
  }
  if (o.collect) {
    mkdirSync(o.collect, { recursive: true });
    for (const { offer, source } of HAND_GROUPS.flatMap((group) => Object.values(hand[group]))) {
      if (!offer) continue;
      const path = await builder.archive(source);
      copyFileSync(path, join(o.collect, basename(path)));
    }
  }
  const bytes = [...builder.texts.values()].reduce((sum, t) => sum + Buffer.byteLength(t), 0);
  console.log(`${data.components.length} components, ${builder.texts.size} texts, ${bytes.toLocaleString('en')} bytes`);
  return 0;
}

if (import.meta.main) await run(USAGE, main);
