#!/usr/bin/env bun
// Base packs of the public site. They are too large for git, so a release of
// this repository holds them and published-packs.json pins them by SHA-256.
//
//   packs.ts stage TAG OUT --sources DIR [--qemu WASM COMMIT] VERSION=DIR...
//       copies the recipe and pack of every VERSION and the source archives in
//       --sources to OUT, under the names the release needs, and writes
//       OUT/published-packs.json. Uploads nothing. --qemu pins the WebAssembly
//       file, adds this repository at COMMIT, and stops unless --sources holds
//       every archive of the QEMU group of the licence page.
//   packs.ts fetch SITE_DIR
//       downloads the pinned packs into SITE_DIR, for the Pages workflow
//
// fetch stops, and leaves no pack behind, if a file differs from its pin, a
// recipe is not publishable, the release lacks a source archive, or the site
// has a QEMU build that is not pinned or whose source is not complete. Run scan-artifact.ts on
// SITE_DIR afterwards.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packDir, type PinnedFile, type PublishedPack, type PublishedPacks, type PublishedQemu } from '../../web/src/disk/published.ts';

const LIST = join(import.meta.dir, '../../web/src/disk/published-packs.json');
const LICENCES = join(import.meta.dir, '../../web/src/licences/data.json');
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
  if (list.qemu && (!/^[0-9a-f]{40}$/.test(list.qemu.commit) || !pinned(list.qemu.wasm))) throw new Error(`bad QEMU entry: ${JSON.stringify(list.qemu)}`);
  if (new Set(list.packs.map((p) => p.version)).size !== list.packs.length) throw new Error('a version is listed twice');
  if (list.packs.length + list.sources.length > 0 && (typeof list.release !== 'string' || !NAME.test(list.release))) throw new Error('files without a release');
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

/** Archives of QEMU and all it links, with the hashes of the licence page. */
export function qemuArchives(data: string): Map<string, string> {
  const { components } = JSON.parse(data) as { components: { group: string; name: string; source: { url: string; file?: string; sha256?: string } }[] };
  const found = new Map<string, string>();
  for (const { group, name, source } of components) {
    if (group !== 'qemu') continue;
    if (!source.sha256) throw new Error(`${name}: source archive without SHA-256`);
    found.set(source.file ?? source.url.split('/').at(-1)!, source.sha256);
  }
  if (found.size === 0) throw new Error('no source archive of QEMU is listed');
  return found;
}

/** Our patches, devices and build scripts at the commit of the QEMU build. */
export const ownSource = (commit: string): string => `ad5m-emulator-${commit.slice(0, 12)}.tar.gz`;

/** What keeps a release from being the complete source of its QEMU build. */
export function qemuGaps(list: PublishedPacks, archives: Map<string, string>): string[] {
  if (!list.qemu) return ['published-packs.json does not name the commit of the QEMU build'];
  const gaps = [...archives].flatMap(([name, want]) => {
    const got = list.sources.find((s) => s.name === name);
    if (!got) return [`${name} is missing`];
    return got.sha256 === want ? [] : [`${name} has SHA-256 ${got.sha256}, the licence page names ${want}`];
  });
  const own = ownSource(list.qemu.commit);
  return list.sources.some((s) => s.name === own) ? gaps : [...gaps, `${own} is missing`];
}

/** Throws if site holds a QEMU build other than the pinned one, or one without its source. */
export function checkQemuSource(list: PublishedPacks, site: string, archives: Map<string, string>): void {
  const files = readdirSync(site, { recursive: true, encoding: 'utf8' }).filter((f) => /qemu[^/]*\.wasm$/.test(f));
  if (files.length === 0) return;
  const gaps = qemuGaps(list, archives);
  for (const f of files) {
    if (list.qemu && sha256(readFileSync(join(site, f))) !== list.qemu.wasm.sha256) gaps.push(`${f} is not the pinned build`);
  }
  if (gaps.length > 0) throw new Error(`the site has QEMU, but its source is not complete: ${gaps.join('; ')}`);
}

/** Puts every pinned pack into site and returns their directories. */
export async function fetchPacks(list: PublishedPacks, site: string, archives: Map<string, string>, releases = RELEASES): Promise<string[]> {
  rmSync(join(site, 'firmware'), { recursive: true, force: true });
  checkQemuSource(list, site, archives);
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

export interface QemuBuild {
  wasm: string;
  commit: string;
  archives: Map<string, string>;
  /** Clone of this repository that has the commit. */
  repo: string;
}

/** Writes this repository at a commit. The same commit gives the same bytes. */
function writeOwnSource(repo: string, commit: string, out: string): void {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a full commit id: ${commit}`);
  const file = join(out, ownSource(commit));
  const prefix = `ad5m-emulator-${commit.slice(0, 12)}/`;
  const run = Bun.spawnSync(['git', '-C', repo, 'archive', '--format=tar.gz', `--prefix=${prefix}`, `--output=${file}`, commit], { timeout: TIMEOUT_MS });
  if (!run.success) throw new Error(`git archive ${commit}: ${run.stderr.toString().trim()}`);
}

/** Collects the files of a release in out. */
export function stagePacks(release: string, out: string, sourceDir: string, dirs: [version: string, dir: string][], build?: QemuBuild): PublishedPacks {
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
  let qemu: PublishedQemu | undefined;
  if (build) {
    writeOwnSource(build.repo, build.commit, out);
    const name = ownSource(build.commit);
    sources.push({ name, ...pin(readFileSync(join(out, name))) });
    qemu = { commit: build.commit, wasm: pin(readFileSync(build.wasm)) };
  }
  const text = `${JSON.stringify({ release, packs, sources, ...(qemu ? { qemu } : {}) }, null, 2)}\n`;
  const list = parsePacks(text);
  const gaps = build ? qemuGaps(list, build.archives) : [];
  if (gaps.length > 0) throw new Error(`source of QEMU: ${gaps.join('; ')}`);
  writeFileSync(join(out, 'published-packs.json'), text);
  return list;
}

async function main(argv: string[]): Promise<void> {
  const [cmd, a, b, flag, sources, ...rest] = argv;
  const archives = () => qemuArchives(readFileSync(LICENCES, 'utf8'));
  const [wasm, commit] = rest[0] === '--qemu' ? rest.splice(0, 3).slice(1) : [];
  if (argv.includes('--qemu') && !commit) throw new Error('--qemu needs WASM and COMMIT');
  if (cmd === 'fetch' && a && !b) {
    const made = await fetchPacks(parsePacks(readFileSync(LIST, 'utf8')), a, archives());
    console.log(`[packs] ${made.length ? made.join(', ') : 'no pack is published'}`);
  } else if (cmd === 'stage' && a && b && flag === '--sources' && sources && rest.length > 0) {
    const list = stagePacks(a, b, sources, rest.map((d) => {
      const i = d.indexOf('=');
      return [d.slice(0, i), d.slice(i + 1)];
    }), wasm && commit ? { wasm, commit, archives: archives(), repo: join(import.meta.dir, '../..') } : undefined);
    console.log(`[packs] ${list.packs.length} packs and ${list.sources.length} source files in ${b}`);
  } else {
    throw new Error('usage: packs.ts fetch SITE_DIR | stage TAG OUT --sources DIR [--qemu WASM COMMIT] VERSION=DIR...');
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
