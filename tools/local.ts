#!/usr/bin/env bun
// Runs the emulated printer with the official firmware on this computer, from
// nothing but a clone of this repository. Ctrl-C ends it.
//
// Usage: bun tools/local.ts [--browser] [VERSION] [--ota FILE]
//          [--release DIR] [--port N]
//
//   VERSION       firmware: 5.2.0 (default) or 5.1.9
//   --browser     run QEMU as WebAssembly in the browser; without it in the
//                 native build, which scripts/build-native.sh makes
//   --ota FILE    the official package, instead of downloading it
//   --release DIR files of a release that is not published, from
//                 tools/verify/packs.ts stage
//   --port N      port of the page (default: a free one)
//
// The parts we built come from the release that published-packs.json pins, the
// package from FlashForge or the public archive. All are checked and kept in
// build/local, so that the next start needs no network.
// tools/local-executable.ts is the same program as one file.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createOtaReader, type RecipeOta } from '../web/src/disk/ota-source.ts';
import { packDir, type PinnedFile, type PublishedPack, type PublishedPacks, type PublishedQemu } from '../web/src/disk/published.ts';
import type { DiskRecipe } from '../web/src/disk/resolver.ts';
import { readBootFiles } from '../web/src/vm/boot-files.ts';
import { buildSite, main as live, servePage } from './bridge/live.ts';
import { assembleDisk, dataBytes, hashDisk } from './image/assemble.ts';
import { checkPair, download, machineDir, packAsset, parsePacks, QEMU_FILES, recipeAsset, RELEASES } from './verify/packs.ts';

const ROOT = resolve(import.meta.dir, '..');
const LIST = join(ROOT, 'web/src/disk/published-packs.json');
const DOWNLOAD_MS = 30 * 60_000;
const PARALLEL_READS = 4;
/** For what the guest writes, the built page and rounding. */
const SPARE_BYTES = 500_000_000;

/** Where the program runs from: a clone, or the executable. */
export interface Place {
  /** How the user starts it. */
  command: string;
  /** For everything that is downloaded or made. */
  dir: string;
  list: string;
  /** The built page. Without it the page is built from the clone. */
  site?: string;
}

const CLONE: Place = { command: 'bun tools/local.ts', dir: join(ROOT, 'build/local'), list: LIST };

/** Directory of the executable's files. The XDG specification ignores a relative path. */
export const cacheDir = (xdg: string | undefined, home: string): string =>
  join(xdg && isAbsolute(xdg) ? xdg : join(home, '.cache'), 'ad5m-emulator/local');

const usage = ({ command, site }: Place): string =>
  `Usage: ${command} ${site === undefined ? '[--browser] ' : ''}[VERSION] [--ota FILE] [--release DIR] [--port N]${site === undefined ? '' : `\n       ${command} --licences`}`;

const mb = (bytes: number): string => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} kB` : `${Math.ceil(bytes / 1e6)} MB`);

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const part of Bun.file(path).stream()) hash.update(part);
  return hash.digest('hex');
}

async function matches(path: string, want: PinnedFile): Promise<boolean> {
  return existsSync(path) && statSync(path).size === want.size && (await sha256(path)) === want.sha256;
}

function needSpace(dir: string, bytes: number): void {
  const { bavail, bsize } = statfsSync(dir);
  const free = bavail * bsize;
  if (free < bytes) throw new Error(`${dir} needs ${mb(bytes)} of free disk space, but has ${mb(free)}.`);
}

/** `path` with the content that `want` pins; `make` writes it if it is missing or damaged. */
async function keep(path: string, want: PinnedFile, make: (part: string) => Promise<void>): Promise<string> {
  if (await matches(path, want)) return path;
  const part = `${path}.part`;
  rmSync(part, { force: true });
  try {
    await make(part);
    if (!(await matches(part, want))) throw new Error(`${path}: the new file differs from its SHA-256`);
    renameSync(part, path);
  } finally {
    rmSync(part, { force: true });
  }
  return path;
}

/** Downloads the official package. Every chunk is checked by the reader. */
export async function fetchOta(ota: RecipeOta, part: string): Promise<void> {
  const reader = createOtaReader(ota);
  let from = '';
  reader.subscribe(({ active }) => {
    if (active && active.label !== from) console.log(`Downloading the official package, ${mb(ota.size)}: ${from = active.label}`);
  });
  const file = await open(part, 'wx');
  try {
    let next = 0;
    const all = await Promise.allSettled(Array.from({ length: PARALLEL_READS }, async () => {
      for (let i = next++; i < ota.chunks.length; i = next++) {
        const data = await reader.readChunk(i);
        await file.write(data, 0, data.length, i * ota.chunk_bytes);
      }
    }));
    for (const one of all) if (one.status === 'rejected') throw one.reason;
  } finally {
    await file.close();
  }
}

export interface Source {
  list: PublishedPacks;
  /** URL of the directory that has the files, with a slash at its end. */
  base: string;
}

/** Throws with words for the user if nothing is published yet. */
export function openSource(release?: string, list = LIST): Source {
  const from = release === undefined ? list : join(release, 'published-packs.json');
  if (!existsSync(from)) throw new Error(`${from} not found. --release takes a directory made by tools/verify/packs.ts stage.`);
  const packs = parsePacks(readFileSync(from, 'utf8'));
  if (packs.packs.length === 0) {
    throw new Error('No release with the base pack is published yet, so there is nothing to download.\nWith files of your own, from tools/verify/packs.ts stage: --release DIR');
  }
  return { list: packs, base: release === undefined ? `${RELEASES}${packs.release}/` : `${pathToFileURL(resolve(release)).href}/` };
}

export interface Files {
  pack: PublishedPack;
  recipe: DiskRecipe;
  basePack: string;
  ota: string;
}

/** Recipe, base pack and package of a version in `dir`, from there or downloaded. */
export async function getFiles({ list, base }: Source, version: string, dir: string, ota?: string): Promise<Files> {
  const pack = list.packs.find((p) => p.version === version);
  if (!pack) throw new Error(`Firmware ${version} is not in the release. It has ${list.packs.map((p) => p.version).join(' and ')}.`);
  mkdirSync(dir, { recursive: true });
  const get = (name: string, want: PinnedFile) => keep(join(dir, name), want, async (part) => {
    needSpace(dir, want.size + SPARE_BYTES);
    console.log(`Getting ${name}, ${mb(want.size)}`);
    writeFileSync(part, await download(base + name, want, DOWNLOAD_MS));
  });
  const recipePath = await get(recipeAsset(version), pack.recipe);
  const basePack = await get(packAsset(version), pack.pack);
  const text = readFileSync(recipePath);
  checkPair(text, readFileSync(basePack));
  const recipe = JSON.parse(text.toString()) as DiskRecipe;
  const want = { size: recipe.ota.size, sha256: recipe.ota.sha256 };
  if (ota !== undefined && !(await matches(ota, want))) throw new Error(`${ota} is not the official package ${version}: its size or SHA-256 differs.`);
  const otaPath = await keep(join(dir, `ota-${version}.tgz`), want, async (part) => {
    needSpace(dir, want.size + SPARE_BYTES);
    if (ota === undefined) await fetchOta(recipe.ota, part);
    else copyFileSync(ota, part, constants.COPYFILE_FICLONE);
  });
  return { pack, recipe, basePack, ota: otaPath };
}

/** Eboard bootloader and, for the browser, QEMU. */
export async function getMachine({ list, base }: Source, parts: readonly (keyof PublishedQemu)[], dir: string): Promise<Record<string, string>> {
  const { qemu } = list;
  if (!qemu) throw new Error('The release has no QEMU build and no eboard bootloader.');
  const got: Record<string, string> = {};
  for (const part of parts) {
    const name = QEMU_FILES[part];
    got[name] = await keep(join(dir, name), qemu[part], async (to) => {
      needSpace(dir, qemu[part].size + SPARE_BYTES);
      console.log(`Getting ${name}, ${mb(qemu[part].size)}`);
      writeFileSync(to, await download(base + name, qemu[part], DOWNLOAD_MS));
    });
  }
  return got;
}

/** The disk of `files` in `dir`. A disk that is not what was written there is made again. */
export async function getDisk({ pack, recipe, basePack, ota }: Files, dir: string): Promise<string> {
  const path = join(dir, `disk-${pack.version}.img`);
  const note = `${path}.sha256`;
  // The note names the recipe too: a new one makes a new disk.
  const says = (sha: string) => `${pack.recipe.sha256} ${sha}\n`;
  if (existsSync(path) && existsSync(note) && statSync(path).size === recipe.disk_size
    && readFileSync(note, 'utf8') === says(await hashDisk(recipe, path))) return path;
  const part = `${path}.part`;
  for (const old of [note, path, part]) rmSync(old, { force: true });
  needSpace(dir, dataBytes(recipe) + SPARE_BYTES);
  console.log(`Writing the disk, ${mb(dataBytes(recipe))}`);
  try {
    const { sha256: sha } = await assembleDisk(recipe, Bun.file(basePack), Bun.file(ota), part);
    renameSync(part, path);
    writeFileSync(note, says(sha));
  } finally {
    rmSync(part, { force: true });
  }
  return path;
}

/** Puts the firmware of both controller boards, read from the disk, into `dir`. */
async function getControllers(disk: string, dir: string): Promise<string> {
  const file = Bun.file(disk);
  const { controllers } = await readBootFiles({ read: async (at, length) => new Uint8Array(await file.slice(at, at + length).arrayBuffer()) });
  if (!controllers) throw new Error(`${disk} has no firmware for the controller boards`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  writeFileSync(join(dir, 'Mainboard-0.bin'), controllers.mainboard);
  writeFileSync(join(dir, 'Eboard-0.hex'), controllers.eboard);
  return dir;
}

/** The files that the page finds beside it, by path. local.js is for tools/local-site.config.ts. */
export function siteFiles({ pack, recipe, basePack, ota }: Files, machine: Record<string, string>, list: PublishedPacks): Map<string, Blob> {
  const dir = machineDir(list.qemu!);
  const otaPath = `ota/${pack.version}.tgz`;
  const sources = [{ id: 'local', label: 'This computer', url: otaPath, kind: 'local' as const }];
  const local: DiskRecipe = { ...recipe, ota: { ...recipe.ota, sources } };
  const release = JSON.stringify({ list: { ...list, packs: [pack] }, machine: dir });
  return new Map<string, Blob>([
    ['local.js', new Blob([`globalThis.AD5M_LOCAL = ${release};\n`], { type: 'text/javascript' })],
    [`${packDir(pack)}recipe.json`, new Blob([JSON.stringify(local)], { type: 'application/json' })],
    [`${packDir(pack)}base.pack`, Bun.file(basePack)],
    [otaPath, Bun.file(ota)],
    ...Object.entries(machine).map(([name, path]): [string, Blob] => [dir + name, Bun.file(path)]),
  ]);
}

async function browser(source: Source, version: string, { dir, site }: Place, port: number, ota?: string): Promise<number> {
  const files = await getFiles(source, version, dir, ota);
  const machine = await getMachine(source, ['js', 'wasm', 'bootloader'], dir);
  const built = site ?? buildSite(join(dir, 'site'), join(import.meta.dir, 'local-site.config.ts'));
  const page = servePage(built, port, siteFiles(files, machine, source.list));
  const signalled = new Promise<void>((done) => {
    process.on('SIGINT', () => done());
    process.on('SIGTERM', () => done());
  });
  console.log(`Open http://127.0.0.1:${page.port}/ and choose "Live machine".\nCtrl-C ends the server.`);
  await signalled;
  await page.stop(true);
  return 0;
}

async function main(argv: string[], place: Place): Promise<number> {
  const text = { type: 'string' } as const;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { browser: { type: 'boolean', default: false }, ota: text, release: text, port: { ...text, default: '0' }, help: { type: 'boolean', short: 'h', default: false } } });
  } catch (e) {
    console.error(`${(e as Error).message}\n${usage(place)}`);
    return 2;
  }
  const { values: v, positionals } = parsed;
  const version = positionals[0] ?? '5.2.0';
  const port = Number(v.port);
  if (v.help || positionals.length > 1 || !/^\d+\.\d+\.\d+$/.test(version) || !Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(usage(place));
    return v.help ? 0 : 2;
  }
  // What the user has to do comes before any download.
  const source = openSource(v.release, place.list);
  if (place.site !== undefined) return browser(source, version, place, port, v.ota);
  if (!v.browser && !existsSync(join(ROOT, 'build/native/qemu-system-arm'))) throw new Error('The native QEMU is not built yet. Build it once:\n  scripts/build-native.sh\nOr run it in the browser, which needs no build: bun tools/local.ts --browser');
  if (!existsSync(join(ROOT, 'web/node_modules'))) throw new Error('The page needs its packages once:\n  bun install --frozen-lockfile --cwd web');
  const { dir } = place;
  if (v.browser) return browser(source, version, place, port, v.ota);
  const files = await getFiles(source, version, dir, v.ota);
  const { [QEMU_FILES.bootloader]: iap } = await getMachine(source, ['bootloader'], dir);
  const disk = await getDisk(files, dir);
  const mcus = await getControllers(disk, join(dir, `control-${version}`));
  return live([disk, '--mcus', mcus, '--iap', iap!, '--flash-boot', '--port', v.port]);
}

/** Runs the command line and ends the process. */
export async function run(place: Place): Promise<never> {
  try {
    process.exit(await main(process.argv.slice(2), place));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

if (import.meta.main) await run(CLONE);
