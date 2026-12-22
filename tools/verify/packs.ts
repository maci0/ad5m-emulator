#!/usr/bin/env bun
// Base packs of the public site. They are too large for git, so a release of
// this repository holds them and published-packs.json pins them by SHA-256.
//
//   packs.ts stage TAG OUT --sources DIR --public CLONE --commit COMMIT
//                  --built COMMIT [--qemu WASM] VERSION=DIR...
//       copies the recipe and pack of every VERSION and the source archives in
//       --sources to OUT, under the names the release needs, and writes
//       OUT/published-packs.json. Uploads nothing. --qemu pins the WebAssembly
//       file and the .js beside it. --commit is the commit of the public repository that OUT gets as
//       our own source, --public a clone that has it. --built is the commit of
//       this repository that boot area and QEMU were built from.
//       stage stops if --sources lacks an archive that the licence page names
//       for the boot area or QEMU, if the two commits differ in BUILT_FROM, or
//       if the public one has a file of HELD_BACK.
//   packs.ts fetch SITE_DIR
//       downloads the pinned packs into SITE_DIR, for the Pages workflow
//
// fetch stops, and leaves no pack behind, if a file differs from its pin, a
// recipe is not publishable, the source of the boot area or of QEMU is not
// complete, the release lacks a source archive, or the site has a QEMU build
// that is not pinned. Run scan-artifact.ts on SITE_DIR afterwards.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { packDir, type PinnedFile, type PublishedPack, type PublishedPacks } from '../../web/src/disk/published.ts';

const LIST = join(import.meta.dir, '../../web/src/disk/published-packs.json');
const LICENCES = join(import.meta.dir, '../../web/src/licences/data.json');
const REPOSITORY = 'https://github.com/maci0/ad5m-emulator';
const RELEASES = `${REPOSITORY}/releases/download/`;
/** Directories that boot area and QEMU are built from. */
const BUILT_FROM = ['qemu', 'scripts', 'wasm', 'tools/bootchain'];
/** Not public until the owner decides, see docs/base-pack.md. */
const HELD_BACK = ['tools/rootfs/patches/ad5m-decomp'];
const COMMIT = /^[0-9a-f]{40}$/;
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
  if (list.commit !== undefined && !COMMIT.test(list.commit)) throw new Error(`not a full commit id: ${list.commit}`);
  if (list.qemu && !(pinned(list.qemu.wasm) && pinned(list.qemu.js))) throw new Error(`bad QEMU entry: ${JSON.stringify(list.qemu)}`);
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

/** Source archives of what we build, by name, with the hashes of the licence page. */
export interface Archives {
  boot: Map<string, string>;
  qemu: Map<string, string>;
}

export function readArchives(data: string): Archives {
  const { components } = JSON.parse(data) as { components: { group: string; name: string; source: { url: string; file?: string; sha256?: string } }[] };
  const of = (wanted: string) => {
    const found = new Map<string, string>();
    for (const { group, name, source } of components) {
      // Our own source comes from the commit, see ownSource().
      if (group !== wanted || source.url === REPOSITORY) continue;
      if (!source.sha256) throw new Error(`${name}: source archive without SHA-256`);
      found.set(source.file ?? source.url.split('/').at(-1)!, source.sha256);
    }
    if (found.size === 0) throw new Error(`no source archive of group ${wanted} is listed`);
    return found;
  };
  return { boot: of('boot'), qemu: of('qemu') };
}

/** Loader, patches, devices and build scripts at the public commit. */
export const ownSource = (commit: string): string => `ad5m-emulator-${commit.slice(0, 12)}.tar.gz`;

/** What keeps a release from being the complete source of its boot area and QEMU build. */
export function sourceGaps(list: PublishedPacks, archives: Archives): string[] {
  if (list.packs.length === 0 && !list.qemu) return [];
  const needed = [...(list.packs.length > 0 ? archives.boot : []), ...(list.qemu ? archives.qemu : [])];
  const gaps = needed.flatMap(([name, want]) => {
    const got = list.sources.find((s) => s.name === name);
    if (!got) return [`${name} is missing`];
    return got.sha256 === want ? [] : [`${name} has SHA-256 ${got.sha256}, the licence page names ${want}`];
  });
  if (!list.commit) return [...gaps, 'the commit of our own source is not named'];
  const own = ownSource(list.commit);
  return list.sources.some((s) => s.name === own) ? gaps : [...gaps, `${own} is missing`];
}

/** The script that the same link wrote beside a .wasm file. */
const loaderOf = (wasm: string): string => wasm.replace(/\.wasm$/, '.js');

/** Throws if site holds a QEMU build that is not pinned, or if the release lacks source. */
export function checkSource(list: PublishedPacks, site: string, archives: Archives): void {
  const gaps = sourceGaps(list, archives);
  for (const f of readdirSync(site, { recursive: true, encoding: 'utf8' }).filter((f) => /qemu[^/]*\.wasm$/.test(f))) {
    for (const [file, want] of [[f, list.qemu?.wasm], [loaderOf(f), list.qemu?.js]] as const) {
      const path = join(site, file);
      if (!want || !existsSync(path) || sha256(readFileSync(path)) !== want.sha256) gaps.push(`${file} is not the pinned build`);
    }
  }
  if (gaps.length > 0) throw new Error(`the source of the release is not complete: ${gaps.join('; ')}`);
}

/** Puts every pinned pack into site and returns their directories. */
export async function fetchPacks(list: PublishedPacks, site: string, archives: Archives, releases = RELEASES): Promise<string[]> {
  rmSync(join(site, 'firmware'), { recursive: true, force: true });
  checkSource(list, site, archives);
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

export interface Build {
  /** Clone of the public repository. */
  publicRepo: string;
  /** Commit of publicRepo, on its published main branch. */
  commit: string;
  /** Repository and commit that boot area and QEMU were built from. */
  repo: string;
  built: string;
  archives: Archives;
  /** qemu-system-arm.wasm, with its .js beside it. */
  wasm?: string;
}

function git(repo: string, ...args: string[]): { ok: boolean; out: string; err: string } {
  const run = Bun.spawnSync(['git', '-C', repo, ...args], { timeout: TIMEOUT_MS });
  return { ok: run.success, out: run.stdout.toString().trim(), err: run.stderr.toString().trim() };
}

/** Throws unless the public commit has the source that the binaries were built from. */
export function checkPublicCommit({ publicRepo, commit, repo, built, wasm }: Build): void {
  for (const [where, id] of [[publicRepo, commit], [repo, built]] as const) {
    if (!COMMIT.test(id)) throw new Error(`not a full commit id: ${id}`);
    if (!git(where, 'cat-file', '-e', `${id}^{commit}`).ok) throw new Error(`${where} has no commit ${id}`);
  }
  const origin = git(publicRepo, 'config', '--get', 'remote.origin.url').out;
  if (origin.replace(/\.git$/, '') !== REPOSITORY) throw new Error(`${publicRepo} is not a clone of ${REPOSITORY}`);
  if (!git(publicRepo, 'merge-base', '--is-ancestor', commit, 'refs/remotes/origin/main').ok) throw new Error(`${commit} is not on the public main branch`);
  const held = git(publicRepo, 'ls-tree', '-r', '--name-only', commit, '--', ...HELD_BACK);
  if (!held.ok) throw new Error(`git ls-tree ${commit}: ${held.err}`);
  if (held.out) throw new Error(`${commit} has files that are held back: ${held.out.replaceAll('\n', ', ')}`);
  // A tree id covers names, modes and contents of everything below it.
  const tree = (where: string, id: string, dir: string) => git(where, 'rev-parse', '--verify', '--quiet', `${id}:${dir}`).out;
  const different = BUILT_FROM.filter((dir) => {
    const want = tree(repo, built, dir);
    if (!want && (dir !== 'wasm' || wasm)) throw new Error(`${built} has no ${dir}/`);
    return tree(publicRepo, commit, dir) !== want;
  });
  if (different.length > 0) throw new Error(`public commit ${commit} differs from ${built} in ${different.map((d) => `${d}/`).join(', ')}`);
}

/** Writes the public commit as an archive. The same commit gives the same bytes. */
function writeOwnSource(repo: string, commit: string, out: string): void {
  const prefix = `ad5m-emulator-${commit.slice(0, 12)}/`;
  const run = git(repo, 'archive', '--format=tar.gz', `--prefix=${prefix}`, `--output=${resolve(out, ownSource(commit))}`, commit);
  if (!run.ok) throw new Error(`git archive ${commit}: ${run.err}`);
}

/** Collects the files of a release in out. */
export function stagePacks(release: string, out: string, sourceDir: string, dirs: [version: string, dir: string][], build: Build): PublishedPacks {
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length > 0) throw new Error(`${out} is not empty`);
  checkPublicCommit(build);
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
  const { commit } = build;
  writeOwnSource(build.publicRepo, commit, out);
  sources.push({ name: ownSource(commit), ...pin(readFileSync(join(out, ownSource(commit)))) });
  const qemu = build.wasm ? { qemu: { wasm: pin(readFileSync(build.wasm)), js: pin(readFileSync(loaderOf(build.wasm))) } } : {};
  const text = `${JSON.stringify({ release, commit, packs, sources, ...qemu }, null, 2)}\n`;
  const list = parsePacks(text);
  const gaps = sourceGaps(list, build.archives);
  if (gaps.length > 0) throw new Error(`the source of the release is not complete: ${gaps.join('; ')}`);
  writeFileSync(join(out, 'published-packs.json'), text);
  return list;
}

const USAGE = 'usage: packs.ts fetch SITE_DIR | stage TAG OUT --sources DIR --public CLONE --commit COMMIT --built COMMIT [--qemu WASM] VERSION=DIR...';

async function main(args: string[]): Promise<void> {
  const text = { type: 'string' } as const;
  const { values: v, positionals } = parseArgs({
    args, allowPositionals: true, options: { sources: text, public: text, commit: text, built: text, qemu: text },
  });
  const [cmd, a, b, ...dirs] = positionals;
  const archives = readArchives(readFileSync(LICENCES, 'utf8'));
  if (cmd === 'fetch' && a && !b) {
    const made = await fetchPacks(parsePacks(readFileSync(LIST, 'utf8')), a, archives);
    console.log(`[packs] ${made.length ? made.join(', ') : 'no pack is published'}`);
  } else if (cmd === 'stage' && a && b && v.sources && v.public && v.commit && v.built && dirs.length > 0) {
    const list = stagePacks(a, b, v.sources, dirs.map((d) => {
      const i = d.indexOf('=');
      return [d.slice(0, i), d.slice(i + 1)];
    }), { publicRepo: v.public, commit: v.commit, repo: join(import.meta.dir, '../..'), built: v.built, archives, wasm: v.qemu });
    console.log(`[packs] ${list.packs.length} packs and ${list.sources.length} source files in ${b}`);
  } else {
    throw new Error(USAGE);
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
