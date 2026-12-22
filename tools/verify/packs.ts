#!/usr/bin/env bun
// Base packs of the public site. They are too large for git, so a release of
// this repository holds them and published-packs.json pins them by SHA-256.
//
//   packs.ts stage TAG OUT --sources DIR VERSION=DIR...
//       copies the recipe and pack of every VERSION and the source archives in
//       --sources to OUT, under the names the release needs, and writes
//       OUT/published-packs.json. Uploads nothing.
//   packs.ts fetch SITE_DIR
//       downloads the pinned packs into SITE_DIR, for the Pages workflow
//
// fetch stops, and leaves no pack behind, if a file differs from its pin, a
// recipe is not publishable, or the release lacks a source archive. Run
// scan-artifact.ts on SITE_DIR afterwards.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packDir, type PinnedFile, type PublishedPack, type PublishedPacks } from '../../web/src/disk/published.ts';

const LIST = join(import.meta.dir, '../../web/src/disk/published-packs.json');
const RELEASES = 'https://github.com/maci0/ad5m-emulator/releases/download/';
/** GitHub: "Each file included in a release must be under 2 GiB." */
const MAX_ASSET = 2 ** 31 - 1;
const TIMEOUT_MS = 120_000;
/** GitHub renames release files with other characters. */
const NAME = /^[A-Za-z0-9][\w.-]*$/;

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const pin = (data: Uint8Array): PinnedFile => ({ size: data.byteLength, sha256: sha256(data) });
const recipeAsset = (version: string): string => `recipe-${version}.json`;
const packAsset = (version: string): string => `base-${version}.pack`;

export function parsePacks(text: string): PublishedPacks {
  const list = JSON.parse(text) as PublishedPacks;
  const pinned = (f: PinnedFile | undefined) =>
    f !== undefined && Number.isSafeInteger(f.size) && f.size > 0 && f.size <= MAX_ASSET && /^[0-9a-f]{64}$/.test(f.sha256);
  if (!Array.isArray(list.packs) || !Array.isArray(list.sources)) throw new Error('pack list has an unknown format');
  for (const p of list.packs) {
    if (!/^\d+\.\d+\.\d+$/.test(p.version) || !pinned(p.recipe) || !pinned(p.pack)) throw new Error(`bad pack entry: ${JSON.stringify(p)}`);
  }
  for (const s of list.sources) if (!NAME.test(s.name) || !pinned(s)) throw new Error(`bad source entry: ${JSON.stringify(s)}`);
  if (new Set(list.packs.map((p) => p.version)).size !== list.packs.length) throw new Error('a version is listed twice');
  if (list.packs.length > 0 && (typeof list.release !== 'string' || !NAME.test(list.release))) throw new Error('packs without a release');
  if (list.packs.length > 0 && list.sources.length === 0) throw new Error('packs without their source archives');
  return list;
}

/** Throws unless the recipe may be published and describes this pack. */
export function checkPair(recipe: Uint8Array, pack: Uint8Array): void {
  const r = JSON.parse(new TextDecoder().decode(recipe)) as {
    version: number; local_only: boolean;
    base: { pack_size: number; chunks: { off: number; comp_len: number; comp_sha256: string }[] };
  };
  if (r.version !== 2) throw new Error(`recipe version ${r.version} is not supported`);
  if (r.local_only !== false) throw new Error('recipe is local_only and must not be published');
  let end = 0;
  for (const c of r.base.chunks) {
    if (c.off !== end || sha256(pack.subarray(c.off, c.off + c.comp_len)) !== c.comp_sha256) throw new Error(`pack differs from its recipe at byte ${end}`);
    end += c.comp_len;
  }
  if (end !== pack.byteLength || r.base.pack_size !== end) throw new Error('pack size differs from its recipe');
}

async function download(url: string, want: PinnedFile): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.byteLength !== want.size) throw new Error(`${url}: ${data.byteLength} bytes, expected ${want.size}`);
  if (sha256(data) !== want.sha256) throw new Error(`${url}: SHA-256 differs from published-packs.json`);
  return data;
}

/** Puts every pinned pack into site and returns their directories. */
export async function fetchPacks(list: PublishedPacks, site: string, releases = RELEASES): Promise<string[]> {
  rmSync(join(site, 'firmware'), { recursive: true, force: true });
  if (list.packs.length === 0) return [];
  const at = (name: string) => `${releases}${list.release}/${name}`;
  // The licences ask for the source next to the binaries.
  await Promise.all(list.sources.map(async (s) => {
    const response = await fetch(at(s.name), { method: 'HEAD', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const size = Number(response.headers.get('content-length'));
    if (!response.ok || size !== s.size) throw new Error(`${at(s.name)}: HTTP ${response.status}, ${size} bytes, expected ${s.size}`);
  }));
  const files: [PublishedPack, Uint8Array, Uint8Array][] = [];
  for (const p of list.packs) {
    const recipe = await download(at(recipeAsset(p.version)), p.recipe);
    const pack = await download(at(packAsset(p.version)), p.pack);
    checkPair(recipe, pack);
    files.push([p, recipe, pack]);
  }
  return files.map(([p, recipe, pack]) => {
    const dir = join(site, packDir(p));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'recipe.json'), recipe);
    writeFileSync(join(dir, 'base.pack'), pack);
    return packDir(p);
  });
}

/** Collects the files of a release in out. */
export function stagePacks(release: string, out: string, sourceDir: string, dirs: [version: string, dir: string][]): PublishedPacks {
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length > 0) throw new Error(`${out} is not empty`);
  const packs = dirs.map(([version, dir]) => {
    const recipe = readFileSync(join(dir, 'recipe.json'));
    const pack = readFileSync(join(dir, 'base.pack'));
    checkPair(recipe, pack);
    writeFileSync(join(out, recipeAsset(version)), recipe);
    writeFileSync(join(out, packAsset(version)), pack);
    return { version, recipe: pin(recipe), pack: pin(pack) };
  });
  const sources = readdirSync(sourceDir).sort().map((name) => {
    const from = join(sourceDir, name);
    if (!statSync(from).isFile()) throw new Error(`not a file: ${from}`);
    copyFileSync(from, join(out, name));
    return { name, ...pin(readFileSync(from)) };
  });
  const text = `${JSON.stringify({ release, packs, sources }, null, 2)}\n`;
  const list = parsePacks(text);
  writeFileSync(join(out, 'published-packs.json'), text);
  return list;
}

async function main(argv: string[]): Promise<void> {
  const [cmd, a, b, flag, sources, ...dirs] = argv;
  if (cmd === 'fetch' && a && !b) {
    const made = await fetchPacks(parsePacks(readFileSync(LIST, 'utf8')), a);
    console.log(`[packs] ${made.length ? made.join(', ') : 'no pack is published'}`);
  } else if (cmd === 'stage' && a && b && flag === '--sources' && sources && dirs.length > 0) {
    const list = stagePacks(a, b, sources, dirs.map((d) => {
      const i = d.indexOf('=');
      return [d.slice(0, i), d.slice(i + 1)];
    }));
    console.log(`[packs] ${list.packs.length} packs and ${list.sources.length} source files in ${b}`);
  } else {
    throw new Error('usage: packs.ts fetch SITE_DIR | stage TAG OUT --sources DIR VERSION=DIR...');
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (err) {
    console.error(`[packs] FAIL ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
