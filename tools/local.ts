#!/usr/bin/env bun
// Runs the emulated printer with the official firmware on this computer, from
// nothing but a clone of this repository. Ctrl-C ends it.
//
// Usage: bun tools/local.ts [--browser] [VERSION] [--fresh] [--reset]
//          [--usb PATH]... [--net] [--ota FILE] [--release DIR] [--port N]
//
//   VERSION       firmware: 5.2.0 (default) or 5.1.9
//   --browser     run QEMU as WebAssembly in the browser; without it in the
//                 native build, which scripts/build-native.sh makes
//   --fresh       start from the factory state and keep nothing
//   --reset       delete what earlier starts of this version kept, then start
//   --usb PATH    USB stick in the port at power on: files or folders, or one
//                 raw .img; what the printer writes to it is discarded
//   --net         network of the printer, without a way out: this computer
//                 reaches the pages, Moonraker and SSH of Forge-X
//   --ota FILE    the official package, instead of downloading it
//   --release DIR files of a release that is not published, from
//                 tools/verify/packs.ts stage
//   --port N      port of the page (default: 17325 with --browser, where the
//                 browser keeps the printers per port; else a free one). 0: a
//                 free one
//
// The parts we built come from the release that published-packs.json pins, the
// package from FlashForge or the public archive. All are checked and kept in
// build/local, so that the next start needs no network.
// What the native machine writes to its disk is kept there too, for the next
// start of the same version.
// tools/local-executable.ts is the same program as one file.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createOtaReader, type RecipeOta } from '../web/src/disk/ota-source.ts';
import { packDir, type PinnedFile, type PublishedPack, type PublishedPacks, type PublishedQemu } from '../web/src/disk/published.ts';
import type { DiskRecipe } from '../web/src/disk/resolver.ts';
import { type BootFiles, readBootFiles } from '../web/src/vm/boot-files.ts';
import { buildSite, main as live, servePage } from './bridge/live.ts';
import { assembleDisk, dataBytes, hashDisk } from './image/assemble.ts';
import { checkPair, download, machineDir, packAsset, parsePacks, QEMU_FILES, recipeAsset, RELEASES } from './verify/packs.ts';

const ROOT = resolve(import.meta.dir, '..');
const LIST = join(ROOT, 'web/src/disk/published-packs.json');
const DOWNLOAD_MS = 30 * 60_000;
const PARALLEL_READS = 4;
/** For what the guest writes, the built page and rounding. */
const SPARE_BYTES = 500_000_000;
/** For what the printer writes to a kept disk: installing Forge-X writes about 1 GB. */
const SPARE_KEPT_BYTES = 1_500_000_000;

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

/** The page of the browser way. Fixed, because its address is where the browser keeps the printers. Below the ports that systems hand out. */
export const BROWSER_PORT = 17325;
/** How local.js begins. */
const LOCAL_JS = 'globalThis.AD5M_LOCAL = ';

/** Throws with words for the user if `port` of 127.0.0.1 is taken. */
export async function needPort(port: number): Promise<void> {
  const probe = createServer();
  const failed = await new Promise<NodeJS.ErrnoException | null>((done) => {
    probe.once('error', done);
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(null)));
  });
  if (!failed) return;
  if (failed.code !== 'EADDRINUSE') throw new Error(`Port ${port} of 127.0.0.1 cannot be used: ${failed.code ?? failed.message}. Choose another one with --port N.`);
  const url = `http://127.0.0.1:${port}/`;
  const ours = await fetch(`${url}local.js`, { redirect: 'error', signal: AbortSignal.timeout(1000) }).then(startsLikeOurs, () => false);
  const why = 'The browser keeps your printers per port: under another one they are not there, so none is taken by itself.';
  throw new Error(ours
    ? `The page already runs at ${url}. Open it there, or end the other program first. For a second page: --port N.\n${why}`
    : `Port ${port} of 127.0.0.1 is taken by another program. End that program, or choose another port with --port N and use the same one each time.\n${why}`);
}

/** Reads no more than the first piece: any program can answer here. */
async function startsLikeOurs(answer: Response): Promise<boolean> {
  const reader = answer.body?.getReader();
  const first = await reader?.read();
  await reader?.cancel();
  return answer.ok && new TextDecoder().decode(first?.value).startsWith(LOCAL_JS);
}

const usage = ({ command, site }: Place): string =>
  `Usage: ${command} ${site === undefined ? '[--browser] ' : ''}[VERSION] ${site === undefined ? '[--fresh] [--reset] [--usb PATH]... [--net] ' : ''}[--ota FILE] [--release DIR] [--port N]${site === undefined ? '' : `\n       ${command} --licences`}
--port: ${site === undefined ? `with --browser ${BROWSER_PORT}, else a free one` : BROWSER_PORT}, if not given. The browser keeps your printers per port, so use the same one each time.`;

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

/** The disk that a version writes to. The name has the recipe of the factory disk it was made from. */
export const keptDisk = (dir: string, { version, recipe }: PublishedPack): string =>
  join(dir, `kept-${version}-${recipe.sha256.slice(0, 12)}.img`);

/** All of a version, also those made from an earlier release. */
export const keptDisks = (dir: string, version: string): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(`kept-${version}-`) && f.endsWith('.img')).sort().map((f) => join(dir, f)) : [];

/** Date of the last change and size, for the user. */
export function describe(path: string): string {
  const { mtime, blocks } = statSync(path);
  const two = (n: number) => String(n).padStart(2, '0');
  const day = `${mtime.getFullYear()}-${two(mtime.getMonth() + 1)}-${two(mtime.getDate())}`;
  return `${day} ${two(mtime.getHours())}:${two(mtime.getMinutes())}, ${mb(blocks * 512)}`;
}

/** Back to the factory state. Says what it deletes. */
export function reset(dir: string, version: string): void {
  const kept = keptDisks(dir, version);
  if (kept.length === 0) console.log(`Firmware ${version} has no kept disk.`);
  for (const path of kept) {
    console.log(`Deleting the kept disk of firmware ${version} from ${describe(path)}: ${path}`);
    rmSync(path);
  }
}

/**
 * Holds `version` in `dir` until this process ends, or throws if another one
 * has it. An abstract socket: the kernel removes it with the process.
 */
export async function hold(dir: string, version: string): Promise<{ release(): void }> {
  mkdirSync(dir, { recursive: true });
  const id = createHash('sha256').update(`${realpathSync(dir)}\0${version}`).digest('hex');
  const lock = createServer((s) => s.destroy());
  await new Promise<void>((done, fail) => {
    lock.once('error', (e: NodeJS.ErrnoException) => fail(e.code === 'EADDRINUSE'
      ? new Error(`Firmware ${version} runs already with the kept disk in ${dir}. End that one first, or add --fresh to start one that keeps nothing.`) : e));
    lock.listen(`\0ad5m-emulator-${id}`, done);
  });
  lock.unref();
  return { release: () => void lock.close() };
}

type Controllers = NonNullable<BootFiles['controllers']>;

/** The firmware of both controller boards that a disk holds. */
async function readControllers(disk: string): Promise<Controllers> {
  const file = Bun.file(disk);
  const { controllers } = await readBootFiles({ read: async (at, length) => new Uint8Array(await file.slice(at, at + length).arrayBuffer()) });
  if (!controllers) throw new Error(`${disk} has no firmware for the controller boards`);
  return controllers;
}

/**
 * What to tell the user if the kept disk brings other controller firmware than
 * the boards start with, or null. `read` gives that of the kept disk.
 */
export async function controllerWarning(loaded: Controllers, read: () => Promise<Controllers>): Promise<string | null> {
  let kept: Controllers;
  try {
    kept = await read();
  } catch (e) {
    return `Warning: the controller firmware on the kept disk could not be read (${e instanceof Error ? e.message : String(e)}). The boards start with that of the factory disk.`;
  }
  const other = (['mainboard', 'eboard'] as const).filter((part) => !Buffer.from(kept[part]).equals(loaded[part]));
  return other.length === 0 ? null : `Warning: the kept disk holds other firmware for the ${other.join(' and the ')} than the factory disk. The boards start with the old one of the factory disk, which may not fit the software on the kept disk.`;
}

/** The files that the page finds beside it, by path. local.js is for tools/local-site.config.ts. */
export function siteFiles({ pack, recipe, basePack, ota }: Files, machine: Record<string, string>, list: PublishedPacks): Map<string, Blob> {
  const dir = machineDir(list.qemu!);
  const otaPath = `ota/${pack.version}.tgz`;
  const sources = [{ id: 'local', label: 'This computer', url: otaPath, kind: 'local' as const }];
  const local: DiskRecipe = { ...recipe, ota: { ...recipe.ota, sources } };
  const release = JSON.stringify({ list: { ...list, packs: [pack] }, machine: dir });
  return new Map<string, Blob>([
    ['local.js', new Blob([`${LOCAL_JS}${release};\n`], { type: 'text/javascript' })],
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
  const url = `http://127.0.0.1:${page.port}/`;
  console.log(`Open ${url} and choose "Run the real firmware". ${url}#run starts it at once.\nCtrl-C ends the server.`);
  await signalled;
  await page.stop(true);
  return 0;
}

async function main(argv: string[], place: Place): Promise<number> {
  const text = { type: 'string' } as const;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { browser: { type: 'boolean', default: false }, fresh: { type: 'boolean', default: false }, reset: { type: 'boolean', default: false }, usb: { ...text, multiple: true }, net: { type: 'boolean', default: false }, ota: text, release: text, port: text, help: { type: 'boolean', short: 'h', default: false } } });
  } catch (e) {
    console.error(`${(e as Error).message}\n${usage(place)}`);
    return 2;
  }
  const { values: v, positionals } = parsed;
  const version = positionals[0] ?? '5.2.0';
  const inBrowser = v.browser || place.site !== undefined;
  const port = Number(v.port ?? (inBrowser ? BROWSER_PORT : 0));
  if (v.help || positionals.length > 1 || !/^\d+\.\d+\.\d+$/.test(version) || !Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(usage(place));
    return v.help ? 0 : 2;
  }
  // What the user has to do comes before any download.
  const source = openSource(v.release, place.list);
  if (inBrowser && (v.fresh || v.reset || v.usb || v.net)) throw new Error('--fresh, --reset, --usb and --net are for the native machine.');
  if (inBrowser) await needPort(port);
  if (place.site !== undefined) return browser(source, version, place, port, v.ota);
  if (!v.browser && !existsSync(join(ROOT, 'build/native/qemu-system-arm'))) throw new Error('The native QEMU is not built yet. Build it once:\n  scripts/build-native.sh\nOr run it in the browser, which needs no build: bun tools/local.ts --browser');
  if (!existsSync(join(ROOT, 'web/node_modules'))) throw new Error('The page needs its packages once:\n  bun install --frozen-lockfile --cwd web');
  const { dir } = place;
  if (v.browser) return browser(source, version, place, port, v.ota);
  if (!v.fresh || v.reset) await hold(dir, version);
  if (v.reset) reset(dir, version);
  const files = await getFiles(source, version, dir, v.ota);
  const { [QEMU_FILES.bootloader]: iap } = await getMachine(source, ['bootloader'], dir);
  const disk = await getDisk(files, dir);
  const controllers = await readControllers(disk);
  const mcus = join(dir, `control-${version}`);
  rmSync(mcus, { recursive: true, force: true });
  mkdirSync(mcus);
  writeFileSync(join(mcus, 'Mainboard-0.bin'), controllers.mainboard);
  writeFileSync(join(mcus, 'Eboard-0.hex'), controllers.eboard);
  const keep: string[] = [];
  if (!v.fresh) {
    const kept = keptDisk(dir, files.pack);
    for (const old of keptDisks(dir, version)) {
      if (old !== kept) console.log(`Not used, because it was made from another release: the disk from ${describe(old)} in ${old}. --reset deletes it.`);
    }
    if (existsSync(kept)) {
      console.log(`Going on with the disk from ${describe(kept)}. Factory state: --reset`);
      const warning = await controllerWarning(controllers, () => readControllers(kept));
      if (warning) console.error(warning);
    } else console.log(`What the printer writes is kept in ${kept}. Factory state: --reset`);
    needSpace(dir, (existsSync(kept) ? 0 : dataBytes(files.recipe)) + SPARE_KEPT_BYTES);
    keep.push('--keep', kept);
  }
  return live([disk, '--mcus', mcus, '--iap', iap!, '--flash-boot', '--port', String(port), ...(files.recipe.add_ons === true ? [] : ['--no-add-ons']), ...(files.recipe.forge_x_usb === true ? [] : ['--no-forge-x-usb']), ...keep, ...(v.net ? ['--net'] : []), ...(v.usb ?? []).flatMap((p) => ['--usb', p])]);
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
