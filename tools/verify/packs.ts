#!/usr/bin/env bun
// Base packs of the public site. They are too large for git, so a release of
// this repository holds them and published-packs.json pins them by SHA-256.
//
//   packs.ts stage TAG OUT --sources DIR --public CLONE --commit COMMIT
//                  --built COMMIT [--qemu WASM [--emmc hs200] [--timed] [--cpu-speed]]
//                  [--previous LIST] [--replaces RELEASE]... VERSION=DIR...
//       copies the recipe and pack of every VERSION and the source archives in
//       --sources to OUT, under the names the release needs, and writes
//       OUT/published-packs.json. Uploads nothing. --qemu names the WebAssembly
//       file; it, the .js and the eboard_iap_64k.bin beside it go to OUT too.
//       --emmc is for a QEMU with that machine property: new machines get it.
//       --timed is for one with transfer times of the eMMC and the heat of the
//       processor: every new start gets them.
//       --commit is the commit of the public repository that OUT gets as our
//       own source, --public a clone that has it. --built is the commit of
//       this repository that boot area, root file system and QEMU were built
//       from. --previous is the published-packs.json before this release: its
//       release and those in its "earlier" go into the "earlier" of the new one.
//       --replaces names one of these: printers saved and links made in its
//       emulator go on in that of --qemu from then on. Only for one that was
//       shown to reach the same states, see docs/base-pack.md, "Successors".
//       stage stops if --sources lacks an archive that the licence page names
//       for the boot area, either QEMU or a part of the packs whose licence asks
//       for its source, if the two commits differ in BUILT_FROM, if the new list
//       lacks the release that the public main branch lists, or if a build
//       script takes files from another repository of ours, which the release
//       would lack.
//   packs.ts machine
//       prints VITE_MACHINE=DIR/ for the build of the site, or nothing if the
//       list has no QEMU build
//   packs.ts forge-x KEEP_DIR
//       downloads the package of Forge-X from its own release into KEEP_DIR,
//       unless it is there, and prints VITE_FORGE_X=DIR/ for the build of the
//       site. If the right file cannot be had it warns in the log of the
//       workflow, prints nothing and succeeds: the visitor then downloads it.
//   packs.ts fetch SITE_DIR [--forge-x KEEP_DIR]
//       downloads the pinned packs and QEMU builds of the release and of all
//       in "earlier" into SITE_DIR. With VITE_FORGE_X in the build, it copies
//       the package from KEEP_DIR and its licence texts there too.
//
// The Pages workflow runs machine and forge-x before the build and fetch after it.
// fetch stops, and leaves no downloaded file behind, if a file differs from its
// pin, a recipe is not publishable, the source of the boot area or of QEMU is
// not complete, a release lacks a source archive, the site already has a QEMU
// build, was built without the address that machine prints or with that of
// Forge-X but without its package, or would be larger than MAX_SITE. Run scan-artifact.ts on SITE_DIR afterwards.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { FORGE_X } from '../../web/src/disk/installers.ts';
import { machineIn, packDir, type PinnedFile, type PublishedPack, type PublishedPacks, type PublishedQemu, type PublishedRelease } from '../../web/src/disk/published.ts';
import { cpuSpeedOf, emmcOf, timedOf } from '../../web/src/vm/power-on.ts';

const LIST = join(import.meta.dir, '../../web/src/disk/published-packs.json');
const LICENCES = join(import.meta.dir, '../../web/src/licences/data.json');
const TEXTS = join(import.meta.dir, '../../web/src/licences/texts');
const REPOSITORY = 'https://github.com/maci0/ad5m-emulator';
export const RELEASES = `${REPOSITORY}/releases/download/`;
/** Directories that boot area, root file system, QEMU and the eboard bootloader are built from. */
const BUILT_FROM = ['qemu', 'scripts', 'wasm', 'tools/bootchain', 'tools/rootfs', 'firmware'];
/** Files of BUILT_FROM that say what a build downloads. */
const FETCHERS = ['*.sh', '*Dockerfile', '*sources.tsv'];
/** The one fetch from another repository of ours. The release has these files: the archive of OP-TEE on the licence page is made of them. */
const IN_OPTEE_ARCHIVE = /^tools\/bootchain\/own\/optee\.sh:\s*https:\/\/github\.com\/maci0\/ad5m-decomp "\$commit"$/;
const COMMIT = /^[0-9a-f]{40}$/;
/** GitHub: "Each file included in a release must be under 2 GiB." */
const MAX_ASSET = 2 ** 31 - 1;
/**
 * GitHub: "Published GitHub Pages sites may be no larger than 1 GB", read as
 * 10^9 bytes. A new pack pair and QEMU build take about 98 MB, so a site that
 * reaches this limit still has room for one urgent release, for which the limit
 * can be raised, before links have to be given up.
 */
export const MAX_SITE = 900e6;
const TIMEOUT_MS = 120_000;
/** A download that stands still this long has failed. */
const SILENT_MS = 30_000;
/** GitHub renames release files with other characters. */
const NAME = /^[A-Za-z0-9][\w.-]*$/;

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const megabytes = (bytes: number): string => `${Math.ceil(bytes / 1e6)} MB`;
const siteSize = (site: string): number =>
  readdirSync(site, { recursive: true, encoding: 'utf8' }).reduce((sum, f) => {
    const s = statSync(join(site, f));
    return s.isFile() ? sum + s.size : sum;
  }, 0);
const pin = (data: Uint8Array): PinnedFile => ({ size: data.byteLength, sha256: sha256(data) });
export const recipeAsset = (version: string): string => `recipe-${version}.json`;
export const packAsset = (version: string): string => `base-${version}.pack`;
/** Names in the release and in the site, see web/src/vm. */
export const QEMU_FILES = { js: 'qemu-system-arm.js', wasm: 'qemu-system-arm.wasm', bootloader: 'eboard_iap_64k.bin' } as const;
/** In a QEMU that has the options of new printers. */
export const QEMU_HAS = { emmc: 'emmc can only be hs200', timed: 't113-regs/ths-heat', cpuSpeed: 't113-regs/cpu-speed' } as const;
const QEMU_PARTS = ['js', 'wasm', 'bootloader'] as const;

/**
 * Directory of the QEMU build, relative to the page. It changes with each of
 * the three files, so a cached one never meets a newer one.
 */
export const machineDir = (qemu: PublishedQemu): string =>
  `machine-${sha256(Buffer.from(QEMU_PARTS.map((part) => qemu[part].sha256).join('\n'))).slice(0, 12)}/`;

/** The line for the environment of the site's build. */
export const machineEnv = (list: PublishedPacks): string => (list.qemu ? `VITE_MACHINE=${machineDir(list.qemu)}\n` : '');

/** Directory of Forge-X in the site. It has the version, so a page never meets the file of another one. */
export const FORGE_X_DIR = 'forge-x-1.4.2/';

type Package = PinnedFile & { name: string; link: string };

/** The package in `keep`, or null if it is not there or not the right one. */
function kept(keep: string, { name, sha256: want }: Package): Uint8Array | null {
  const path = join(keep, name);
  const data = existsSync(path) ? readFileSync(path) : null;
  return data && sha256(data) === want ? data : null;
}

/** Puts the package into `keep`, unless it is there. Rejects if it cannot be had; `keep` then has no file of that name. */
export async function keepForgeX(keep: string, of: Package = FORGE_X, againAfterMs = 5000): Promise<void> {
  if (kept(keep, of)) return;
  rmSync(join(keep, of.name), { force: true });
  const data = await download(of.link, of).catch(async () => {
    await Bun.sleep(againAfterMs);
    return download(of.link, of);
  });
  mkdirSync(keep, { recursive: true });
  writeFileSync(join(keep, of.name), data);
}

/** The line for the environment of the site's build. */
export const forgeXEnv = `VITE_FORGE_X=${FORGE_X_DIR}\n`;

/** Whether the scripts of a built site name this directory. */
const asksFor = (site: string, dir: string): boolean =>
  readdirSync(site, { recursive: true, encoding: 'utf8' }).some((f) => f.endsWith('.js') && readFileSync(join(site, f), 'utf8').includes(dir));

/** Puts the package and the texts of the licence page about it into a site that was built with its address. Returns whether it was. */
export function addForgeX(site: string, keep: string | undefined, of: Package = FORGE_X): boolean {
  const dir = join(site, FORGE_X_DIR);
  rmSync(dir, { recursive: true, force: true });
  if (!asksFor(site, FORGE_X_DIR)) return false;
  const data = keep === undefined ? null : kept(keep, of);
  if (!data) throw new Error(`the site was built with VITE_FORGE_X=${FORGE_X_DIR}, but ${keep === undefined ? '--forge-x is missing' : `${keep} does not have the right ${of.name}`}`);
  const { components } = JSON.parse(readFileSync(LICENCES, 'utf8')) as { components: { group: string; texts: { name: string; file: string }[] }[] };
  mkdirSync(dir);
  writeFileSync(join(dir, of.name), data);
  for (const { name, file } of components.filter((c) => c.group === 'forge-x').flatMap((c) => c.texts)) copyFileSync(join(TEXTS, file), join(dir, name), constants.COPYFILE_EXCL);
  return true;
}

function checkRelease(list: PublishedRelease): void {
  const pinned = (f: PinnedFile | undefined) =>
    f !== undefined && Number.isSafeInteger(f.size) && f.size > 0 && f.size <= MAX_ASSET && /^[0-9a-f]{64}$/.test(f.sha256);
  if (!Array.isArray(list?.packs) || !Array.isArray(list.sources)) throw new Error('pack list has an unknown format');
  for (const p of list.packs) {
    if (!/^\d+\.\d+\.\d+$/.test(p.version) || !pinned(p.recipe) || !pinned(p.pack)) throw new Error(`bad pack entry: ${JSON.stringify(p)}`);
  }
  for (const s of list.sources) if (!NAME.test(s.name) || !pinned(s)) throw new Error(`bad source entry: ${JSON.stringify(s)}`);
  if (list.commit !== undefined && !COMMIT.test(list.commit)) throw new Error(`not a full commit id: ${list.commit}`);
  if (list.qemu && !QEMU_PARTS.every((part) => pinned(list.qemu?.[part]))) throw new Error(`bad QEMU entry: ${JSON.stringify(list.qemu)}`);
  emmcOf(list.qemu);
  timedOf(list.qemu);
  cpuSpeedOf(list.qemu);
  if (new Set(list.packs.map((p) => p.version)).size !== list.packs.length) throw new Error('a version is listed twice');
  if ((list.packs.length + list.sources.length > 0 || list.qemu) && (typeof list.release !== 'string' || !NAME.test(list.release))) throw new Error('files without a release');
  if (list.packs.length > 0 && list.sources.length === 0) throw new Error('packs without their source archives');
}

export function parsePacks(text: string): PublishedPacks {
  const list = JSON.parse(text) as PublishedPacks;
  checkRelease(list);
  if (!Array.isArray(list.earlier ?? [])) throw new Error('earlier is not a list of releases');
  for (const old of list.earlier ?? []) {
    checkRelease(old);
    if ('earlier' in old || 'successors' in old) throw new Error(`earlier release ${old.release} has a list of its own`);
    if (old.packs.length === 0 && !old.qemu) throw new Error(`earlier release ${old.release} has no files for the site`);
    const gaps = ownGaps(old);
    if (gaps.length > 0) throw new Error(`earlier release ${old.release}: ${gaps.join('; ')}`);
  }
  const names = [list, ...(list.earlier ?? [])].map((r) => r.release);
  if (new Set(names).size !== names.length) throw new Error('a release is listed twice');
  checkSuccessors(list);
  return list;
}

/** Throws unless each successor stands in for an earlier emulator of the site, is on the site itself and starts a printer in the same way. */
function checkSuccessors({ successors, ...list }: PublishedPacks): void {
  if (successors === undefined) return;
  if (!Array.isArray(successors)) throw new Error('successors is not a list');
  const here = new Map([list, ...(list.earlier ?? [])].flatMap(({ qemu }) => (qemu ? [[machineIn(machineDir(qemu))!, qemu] as const] : [])));
  const next = new Map<string, string>();
  for (const s of successors) {
    const { from, to } = s ?? {};
    const [old, now] = [here.get(from), here.get(to)];
    if (!old || !now) throw new Error(`no listed release has the emulator ${old ? to : from} of the successor ${JSON.stringify(s)}`);
    if (next.has(from)) throw new Error(`the emulator ${from} has two successors`);
    if (list.qemu && machineIn(machineDir(list.qemu)) === from) throw new Error(`the emulator ${from} of the present release has a successor`);
    if (old.bootloader.sha256 !== now.bootloader.sha256 || old.emmc !== now.emmc || old.timed !== now.timed || old.cpuSpeed !== now.cpuSpeed) throw new Error(`the emulator ${to} has another bootloader, eMMC mode, timing or processor speed than ${from}, which it replaces`);
    next.set(from, to);
  }
  for (const from of next.keys()) {
    const passed = new Set<string>();
    for (let at: string | undefined = from; at !== undefined; at = next.get(at)) {
      if (passed.has(at)) throw new Error(`the successors of the emulator ${from} have no end`);
      passed.add(at);
    }
  }
}

/** Throws unless the recipe may be published, is for this firmware and describes this pack. */
export function checkPair(version: string, recipe: Uint8Array, pack: Uint8Array): void {
  const r = JSON.parse(new TextDecoder().decode(recipe)) as {
    version: number; local_only: boolean; add_ons?: unknown; forge_x_usb?: unknown;
    ota: { sources: { url: string }[] };
    base: { pack_size: number; chunks: { off: number; comp_len: number; comp_sha256: string }[] };
  };
  if (r.version !== 2) throw new Error(`recipe version ${r.version} is not supported`);
  if (r.local_only !== false) throw new Error('recipe is local_only and must not be published');
  // Left out if false. The recipe goes to the site byte for byte.
  for (const field of ['add_ons', 'forge_x_usb'] as const) if (r[field] !== undefined && typeof r[field] !== 'boolean') throw new Error(`recipe has ${field}: ${JSON.stringify(r[field])}, which is not true or false`);
  // make-recipe.ts names the package by its SHA-256, and the archive's address ends with the version.
  if (!r.ota.sources.some(({ url }) => url.endsWith(`/Adventurer5MPro-${version}.tgz`))) throw new Error(`recipe is not for firmware ${version}`);
  let end = 0;
  for (const c of r.base.chunks) {
    if (c.off !== end || sha256(pack.subarray(c.off, c.off + c.comp_len)) !== c.comp_sha256) throw new Error(`pack differs from its recipe at byte ${end}`);
    end += c.comp_len;
  }
  if (end !== pack.byteLength || r.base.pack_size !== end) throw new Error('pack size differs from its recipe');
}

/** The file at url. Throws if size or SHA-256 differ from the pin, or when no byte comes for `silentMs`. */
export async function download(url: string, want: PinnedFile, timeoutMs = TIMEOUT_MS, silentMs = SILENT_MS, onPart: (part: Uint8Array) => void = () => {}): Promise<Uint8Array> {
  const stop = new AbortController();
  const silent = () => stop.abort(new Error(`nothing came for ${silentMs / 1000} s`));
  let timer = setTimeout(silent, silentMs);
  const parts: Uint8Array[] = [];
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeoutMs)]) });
    if (response.ok) {
      for await (const part of response.body ?? []) {
        clearTimeout(timer);
        timer = setTimeout(silent, silentMs);
        parts.push(part);
        onPart(part);
      }
    }
  } catch (e) {
    throw new Error(`${url} could not be downloaded: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const data = new Uint8Array(Buffer.concat(parts));
  if (data.byteLength !== want.size) throw new Error(`${url}: ${data.byteLength} bytes, expected ${want.size}`);
  if (sha256(data) !== want.sha256) throw new Error(`${url}: SHA-256 differs from the expected one`);
  return data;
}

/** Source archives of what we build, by name, with the hashes of the licence page. */
export interface Archives {
  boot: Map<string, string>;
  qemu: Map<string, string>;
  /**
   * Of the base packs, as far as a licence asks for the source. Only `stage` compares them: the page can name
   * a part of the next release before that is out.
   */
  pack: Map<string, string>;
  /** Of the native QEMU that ad5m-emulator downloads, with every library in it. Only for `stage`, too: the site does not have it. */
  native: Map<string, string>;
  /** The same for Windows and macOS. Empty while nobody has checked what is linked in there. */
  windows: Map<string, string>;
  macos: Map<string, string>;
}

/** As SOURCE in tools/image/component-list.ts. Of a choice of licences the one that asks for less is taken. */
const asksForSource = (licence: string): boolean => licence.split(' OR ').every((one) => /\b(?:L?GPL-|MPL-2\.0|eCos-2\.0)/i.test(one));

export function readArchives(data: string): Archives {
  const { components } = JSON.parse(data) as { components: { group: string; name: string; licence?: string; contains?: string[]; systems?: string[]; source: { url: string; file?: string; sha256?: string } }[] };
  const of = (wanted: string, system?: string) => {
    const found = new Map<string, string>();
    for (const { group, name, licence = '', contains = [], source, systems } of components) {
      // Our own source comes from the commit, see ownSource().
      if (group !== wanted || system !== undefined && !systems?.includes(system) || source.url === REPOSITORY) continue;
      if (group === 'pack' && ![licence, ...contains].some(asksForSource)) continue;
      if (!source.sha256) throw new Error(`${name}: source archive without SHA-256`);
      // component-list.ts --collect writes "_" too: GitHub renames files with a "+".
      found.set((source.file ?? source.url.split('/').at(-1)!).replaceAll('+', '_'), source.sha256);
    }
    if (found.size === 0 && system === undefined) throw new Error(`no source archive of group ${wanted} is listed`);
    return found;
  };
  const port = (system: string) => of('native-port', system);
  return { boot: of('boot'), qemu: of('qemu'), pack: of('pack'), native: of('native'), windows: port('windows'), macos: port('macos') };
}

/** Loader, patches, devices and build scripts at the public commit. */
export const ownSource = (commit: string): string => `ad5m-emulator-${commit.slice(0, 12)}.tar.gz`;

function ownGaps(list: PublishedRelease): string[] {
  if (!list.commit) return ['the commit of our own source is not named'];
  const own = ownSource(list.commit);
  return list.sources.some((s) => s.name === own) ? [] : [`${own} is missing`];
}

/** What keeps a release from being the complete source of its boot area and QEMU build. */
export function sourceGaps(list: PublishedPacks, archives: Pick<Archives, 'boot' | 'qemu'>): string[] {
  if (list.packs.length === 0 && !list.qemu) return [];
  const needed = [...(list.packs.length > 0 ? archives.boot : []), ...(list.qemu ? archives.qemu : [])];
  const gaps = needed.flatMap(([name, want]) => {
    const got = list.sources.find((s) => s.name === name);
    if (!got) return [`${name} is missing`];
    return got.sha256 === want ? [] : [`${name} has SHA-256 ${got.sha256}, the licence page names ${want}`];
  });
  return [...gaps, ...ownGaps(list)];
}

/** Throws if the release lacks source, or if site is not ready for the QEMU build of the list. */
export function checkSource(list: PublishedPacks, site: string, archives: Archives): void {
  const gaps = sourceGaps(list, archives);
  if (gaps.length > 0) throw new Error(`the source of the release is not complete: ${gaps.join('; ')}`);
  const files = readdirSync(site, { recursive: true, encoding: 'utf8' });
  const own = files.filter((f) => /qemu[^/]*\.wasm$/.test(f));
  if (own.length > 0) throw new Error(`the site has a QEMU build that is not from the release: ${own.join(', ')}`);
  if (!list.qemu) return;
  const dir = machineDir(list.qemu);
  if (!asksFor(site, dir)) {
    throw new Error(`the site was built without VITE_MACHINE=${dir}`);
  }
}

interface SiteFile extends PinnedFile {
  name: string;
  url: string;
  /** Firmware of a recipe or pack. */
  version?: string;
}

/** Files of every listed release by directory. Releases with the same files share one, and the first serves it. */
function siteFiles(all: PublishedRelease[], releases: string): Map<string, SiteFile[]> {
  const dirs = new Map<string, SiteFile[]>();
  const add = (dir: string, files: SiteFile[]) => {
    const known = dirs.get(dir);
    if (!known) dirs.set(dir, files);
    else if (files.some((f, i) => f.sha256 !== known[i]?.sha256 || f.size !== known[i]?.size)) throw new Error(`two releases have different files for ${dir}`);
  };
  for (const { release, packs, qemu } of all) {
    const from = (name: string, asset: string, { size, sha256: hash }: PinnedFile): SiteFile =>
      ({ name, url: `${releases}${release}/${asset}`, size, sha256: hash });
    for (const p of packs) {
      const { version } = p;
      add(packDir(p), [{ ...from('recipe.json', recipeAsset(version), p.recipe), version }, { ...from('base.pack', packAsset(version), p.pack), version }]);
    }
    if (qemu) add(machineDir(qemu), QEMU_PARTS.map((part) => from(QEMU_FILES[part], QEMU_FILES[part], qemu[part])));
  }
  return dirs;
}

/**
 * Puts the packs and the QEMU build of every listed release into site and
 * returns their directories. The licence page names the archives of the current
 * release only, so those of an earlier one are compared with its own entry.
 */
export async function fetchPacks(list: PublishedPacks, site: string, archives: Archives, releases = RELEASES): Promise<string[]> {
  for (const name of readdirSync(site)) {
    if (name === 'firmware' || /^machine-[0-9a-f]{12}$/.test(name)) rmSync(join(site, name), { recursive: true });
  }
  checkSource(list, site, archives);
  const all = [list, ...(list.earlier ?? [])];
  const dirs = siteFiles(all, releases);
  const size = siteSize(site) + [...dirs.values()].flat().reduce((sum, f) => sum + f.size, 0);
  if (size > MAX_SITE) {
    throw new Error(`the site would have ${megabytes(size)}, more than our limit of ${megabytes(MAX_SITE)} (GitHub Pages: 1 GB). `
      + 'Take the oldest release out of "earlier" in published-packs.json. Links to its states stop working then, and printers that visitors made with its packs can no longer start');
  }
  // The licences ask for the source next to the binaries.
  await Promise.all(all.flatMap(({ release, sources }) => sources.map(async (s) => {
    const url = `${releases}${release}/${s.name}`;
    const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const got = Number(response.headers.get('content-length'));
    if (!response.ok || got !== s.size) throw new Error(`${url}: HTTP ${response.status}, ${got} bytes, expected ${s.size}`);
  })));
  // Nothing is written before every file is checked.
  const files: [dir: string, name: string, data: Uint8Array][] = [];
  for (const [to, wanted] of dirs) {
    const data: Uint8Array[] = [];
    for (const f of wanted) data.push(await download(f.url, f));
    if (wanted[0]!.version !== undefined) checkPair(wanted[0]!.version, data[0]!, data[1]!);
    files.push(...wanted.map((f, i): [string, string, Uint8Array] => [to, f.name, data[i]!]));
  }
  for (const [to, name, data] of files) {
    mkdirSync(join(site, to), { recursive: true });
    writeFileSync(join(site, to, name), data);
  }
  return [...dirs.keys()];
}

export interface Build {
  /** Clone of the public repository. */
  publicRepo: string;
  /** Commit of publicRepo, on its published main branch or published as the tag of the release. */
  commit: string;
  /** Repository and commit that boot area, root file system and QEMU were built from. */
  repo: string;
  built: string;
  archives: Archives;
  /** qemu-system-arm.wasm, with its .js and eboard_iap_64k.bin beside it. */
  wasm?: string;
  /** The mode of the eMMC that new machines get. */
  emmc?: string;
  /** New starts get PowerOn.timed. */
  timed?: boolean;
  /** New starts get PowerOn.cpuSpeed. */
  cpuSpeed?: boolean;
  /** The list before this release. Its releases stay on the site. */
  previous?: PublishedPacks;
  /** Releases of `previous` whose emulators this one replaces. */
  replaces?: readonly string[];
}

function git(repo: string, ...args: string[]): { ok: boolean; out: string; err: string } {
  const run = Bun.spawnSync(['git', '-C', repo, ...args], { timeout: TIMEOUT_MS });
  return { ok: run.success, out: run.stdout.toString().trim(), err: run.stderr.toString().trim() };
}

/** Throws unless the public commit has the source that the binaries were built from. `release` is the tag. */
export function checkPublicCommit({ publicRepo, commit, repo, built, wasm }: Build, release: string): void {
  for (const [where, id] of [[publicRepo, commit], [repo, built]] as const) {
    if (!COMMIT.test(id)) throw new Error(`not a full commit id: ${id}`);
    if (!git(where, 'cat-file', '-e', `${id}^{commit}`).ok) throw new Error(`${where} has no commit ${id}`);
  }
  const origin = git(publicRepo, 'config', '--get', 'remote.origin.url').out;
  if (origin.replace(/\.git$/, '') !== REPOSITORY) throw new Error(`${publicRepo} is not a clone of ${REPOSITORY}`);
  // Refs that a fetch writes: a branch or tag of the clone itself says nothing about the public repository.
  const tagged = git(publicRepo, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/tags/${release}^{commit}`).out === commit;
  if (!tagged && !git(publicRepo, 'merge-base', '--is-ancestor', commit, 'refs/remotes/origin/main').ok) {
    throw new Error(`${commit} is neither on the public main branch nor the public tag ${release}`);
  }
  /** Mode, content id and path of every file below dir. */
  const files = (where: string, id: string, dir: string): string[] => {
    const run = git(where, 'ls-tree', '-r', '--full-tree', id, '--', `${dir}/`);
    if (!run.ok) throw new Error(`git ls-tree ${id}: ${run.err}`);
    return run.out.split('\n').filter((line) => line !== '');
  };
  const different = BUILT_FROM.filter((dir) => {
    const want = files(repo, built, dir);
    if (want.length === 0 && (dir !== 'wasm' || wasm)) throw new Error(`${built} has no ${dir}/`);
    return files(publicRepo, commit, dir).join('\n') !== want.join('\n');
  });
  if (different.length > 0) throw new Error(`public commit ${commit} differs from ${built} in ${different.map((d) => `${d}/`).join(', ')}`);

  // Exit status 1 without a message: nothing found.
  const uses = git(repo, 'grep', '-E', '[/:]maci0/', built, '--', ...BUILT_FROM.flatMap((dir) => FETCHERS.map((name) => `${dir}/${name}`)));
  if (!uses.ok && uses.err) throw new Error(`git grep ${built}: ${uses.err}`);
  const others = uses.out.split('\n').map((line) => line.slice(built.length + 1))
    .filter((line) => /[/:]maci0\/(?!ad5m-emulator\b)/.test(line) && !/^[^:]+:\s*#/.test(line) && !IN_OPTEE_ARCHIVE.test(line));
  if (others.length > 0) throw new Error(`the build takes files from another repository of ours, which the release lacks: ${others.join('; ')}`);
}

/** Throws if the new list would leave out the release that the public main branch has: its links and the printers made with it would stop. */
function checkPrevious({ publicRepo, previous }: Build, release: string): void {
  const run = git(publicRepo, 'show', 'refs/remotes/origin/main:web/src/disk/published-packs.json');
  const live = run.ok ? (JSON.parse(run.out) as PublishedPacks).release : null;
  if (live === null || live === release || [previous, ...(previous?.earlier ?? [])].some((r) => r?.release === live)) return;
  throw new Error(`the public main branch has release ${live}, ${previous ? `the list of --previous (${previous.release}) lacks it` : 'add its list with --previous'}: links to its states and the printers made with it would stop working`);
}

/** Writes the public commit as an archive. The same commit gives the same bytes. */
export function writeOwnSource(repo: string, commit: string, out: string): void {
  const prefix = `ad5m-emulator-${commit.slice(0, 12)}/`;
  const run = git(repo, 'archive', '--format=tar.gz', `--prefix=${prefix}`, `--output=${resolve(out, ownSource(commit))}`, commit);
  if (!run.ok) throw new Error(`git archive ${commit}: ${run.err}`);
}

/** Collects the files of a release in out. */
export function stagePacks(release: string, out: string, sourceDir: string, dirs: [version: string, dir: string][], build: Build): PublishedPacks {
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length > 0) throw new Error(`${out} is not empty`);
  checkPublicCommit(build, release);
  checkPrevious(build, release);
  const packs = dirs.map(([version, dir]) => {
    const recipe = readFileSync(join(dir, 'recipe.json'));
    const pack = readFileSync(join(dir, 'base.pack'));
    checkPair(version, recipe, pack);
    writeFileSync(join(out, recipeAsset(version)), recipe);
    writeFileSync(join(out, packAsset(version)), pack);
    return { version, recipe: pin(recipe), pack: pin(pack) };
  });
  const { wasm } = build;
  const stagePart = (from: string, name: string): PinnedFile => {
    copyFileSync(from, join(out, name));
    return pin(readFileSync(join(out, name)));
  };
  const qemu: PublishedQemu | undefined = wasm === undefined ? undefined : {
    wasm: stagePart(wasm, QEMU_FILES.wasm),
    js: stagePart(wasm.replace(/\.wasm$/, '.js'), QEMU_FILES.js),
    bootloader: stagePart(join(dirname(wasm), QEMU_FILES.bootloader), QEMU_FILES.bootloader),
    ...(build.emmc !== undefined && { emmc: build.emmc }),
    ...(build.timed && { timed: true as const }),
    ...(build.cpuSpeed && { cpuSpeed: true as const }),
  };
  const has = (text: string) => wasm !== undefined && readFileSync(wasm).includes(text);
  if (build.emmc !== undefined && !has(QEMU_HAS.emmc)) throw new Error('--emmc needs a QEMU that has the property');
  if (build.timed && !has(QEMU_HAS.timed)) throw new Error('--timed needs a QEMU that has the properties');
  if (build.cpuSpeed && !has(QEMU_HAS.cpuSpeed)) throw new Error('--cpu-speed needs a QEMU that has the property');
  const sources = readdirSync(sourceDir).sort().map((name) => {
    const from = join(sourceDir, name);
    if (!statSync(from).isFile()) throw new Error(`not a file: ${from}`);
    // Fails for the name of a file that is there already.
    copyFileSync(from, join(out, name), constants.COPYFILE_EXCL);
    return { name, ...pin(readFileSync(from)) };
  });
  const { commit } = build;
  writeOwnSource(build.publicRepo, commit, out);
  sources.push({ name: ownSource(commit), ...pin(readFileSync(join(out, ownSource(commit)))) });
  const { earlier: older = [], successors: declared = [], ...last } = build.previous ?? { release: null, packs: [], sources: [] };
  const earlier = build.previous && [last, ...older];
  const successors = [...declared, ...(build.replaces ?? []).map((name) => {
    const old = earlier?.find((r) => r.release === name)?.qemu;
    if (!old || !qemu) throw new Error(`--replaces ${name}: ${qemu ? 'the list of --previous has no such release with an emulator' : 'needs --qemu'}`);
    return { from: machineIn(machineDir(old))!, to: machineIn(machineDir(qemu))! };
  })];
  const text = `${JSON.stringify({ release, commit, packs, sources, ...(qemu && { qemu }), ...(earlier && { earlier }), ...(successors.length > 0 && { successors }) }, null, 2)}\n`;
  const list = parsePacks(text);
  const { boot, qemu: emulator, pack, native } = build.archives;
  const gaps = sourceGaps(list, { boot: new Map([...boot, ...pack, ...native]), qemu: emulator });
  if (gaps.length > 0) throw new Error(`the source of the release is not complete: ${gaps.join('; ')}`);
  // "wx": not over a source archive of that name.
  writeFileSync(join(out, 'published-packs.json'), text, { flag: 'wx' });
  return list;
}

const USAGE = 'usage: packs.ts machine | forge-x KEEP_DIR | fetch SITE_DIR [--forge-x KEEP_DIR] | stage TAG OUT --sources DIR --public CLONE --commit COMMIT --built COMMIT [--qemu WASM [--emmc hs200] [--timed] [--cpu-speed]] [--previous LIST] [--replaces RELEASE]... VERSION=DIR...';

async function main(args: string[]): Promise<void> {
  const text = { type: 'string' } as const;
  const { values: v, positionals } = parseArgs({
    args, allowPositionals: true, options: { sources: text, public: text, commit: text, built: text, qemu: text, emmc: text, timed: { type: 'boolean' }, 'cpu-speed': { type: 'boolean' }, previous: text, replaces: { ...text, multiple: true }, 'forge-x': text },
  });
  const [cmd, a, b, ...dirs] = positionals;
  const archives = readArchives(readFileSync(LICENCES, 'utf8'));
  const committed = () => parsePacks(readFileSync(LIST, 'utf8'));
  if (cmd === 'machine' && !a) {
    process.stdout.write(machineEnv(committed()));
  } else if (cmd === 'forge-x' && a && !b) {
    try {
      await keepForgeX(a);
      process.stdout.write(forgeXEnv);
    } catch (err) {
      // GitHub shows this line at the top of the run.
      console.error(`::warning title=The site has no copy of Forge-X::${err instanceof Error ? err.message : String(err)}. Visitors download the package themselves until the next build.`);
    }
  } else if (cmd === 'fetch' && a && !b) {
    // First, so that the limit of the site counts it.
    const forgeX = addForgeX(a, v['forge-x']);
    const made = await fetchPacks(committed(), a, archives);
    if (forgeX) made.push(FORGE_X_DIR);
    console.log(`[packs] ${made.length ? made.join(', ') : 'nothing is published'}; the site has ${megabytes(siteSize(a))} of ${megabytes(MAX_SITE)}`);
  } else if (cmd === 'stage' && a && b && v.sources && v.public && v.commit && v.built && dirs.length > 0) {
    const list = stagePacks(a, b, v.sources, dirs.map((d) => {
      const i = d.indexOf('=');
      return [d.slice(0, i), d.slice(i + 1)];
    }), { publicRepo: v.public, commit: v.commit, repo: join(import.meta.dir, '../..'), built: v.built, archives, wasm: v.qemu, emmc: v.emmc, timed: v.timed, cpuSpeed: v['cpu-speed'], replaces: v.replaces, previous: v.previous === undefined ? undefined : parsePacks(readFileSync(v.previous, 'utf8')) });
    console.log(`[packs] ${list.packs.length} packs and ${list.sources.length} source files in ${b}`);
    console.log(`[packs] earlier releases: ${list.earlier?.map((r) => r.release).join(', ') ?? 'none: links to their states and the printers that visitors have from them stop working'}`);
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
