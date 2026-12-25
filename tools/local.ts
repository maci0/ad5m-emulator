#!/usr/bin/env bun
// Runs the emulated printer with the official firmware on this computer, from
// nothing but a clone of this repository. Ctrl-C ends it.
//
// Usage: bun tools/local.ts [--browser] [VERSION] [--printer NAME | --new]
//          [--fresh] [--reset] [--usb PATH]... [--net] [--ota FILE] [--release DIR]
//          [--qemu FILE] [--port N]
//
//   VERSION       firmware: 5.2.0 (default) or 5.1.9
//   --browser     run QEMU as WebAssembly in the browser; without it in the
//                 native build, which scripts/build-native.sh makes
//   --printer NAME  go on with this kept printer of the version, see below
//   --new         start a new printer beside the kept ones
//   --fresh       start from the factory state and keep nothing
//   --reset       delete the kept printer, then start. Of several: --printer
//   --usb PATH    USB stick in the port at power on: files or folders, or one
//                 raw .img; what the printer writes to it is discarded
//   --net         network of the printer, without a way out: this computer
//                 reaches the pages, Moonraker and SSH of Forge-X
//   --ota FILE    the official package, instead of downloading it
//   --release DIR files of a release that is not published, from
//                 tools/verify/packs.ts stage
//   --qemu FILE   another native qemu-system-arm, with its qemu-img beside it
//   --port N      port of the page (default: 17325 with --browser, where the
//                 browser keeps the printers per port; else a free one). 0: a
//                 free one
//
// The parts we built come from the release that published-packs.json pins, the
// package from FlashForge or the public archive. All are checked and kept in
// build/local, so that the next start needs no network.
// What the native machine writes to its disk is kept there too: the next start
// of the same version goes on with the printer that was used last. A printer
// belongs to the recipe that it was made with and is named by its first 12
// digits. A new release does not touch it: a new printer gets the new recipe.
// tools/local-executable.ts is the same program as one file.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { FORGE_X } from '../web/src/disk/installers.ts';
import { createOtaReader, OtaUnavailableError, type RecipeOta } from '../web/src/disk/ota-source.ts';
import { packDir, recipeName, releaseName, type PinnedFile, type PublishedPack, type PublishedPacks, type PublishedRelease } from '../web/src/disk/published.ts';
import type { DiskRecipe } from '../web/src/disk/resolver.ts';
import { fetchBytes, type FetchBytesOptions } from '../web/src/fetch-bytes.ts';
import { type BootFiles, readBootFiles } from '../web/src/vm/boot-files.ts';
import { buildSite, main as live, portOf, servePage } from './bridge/live.ts';
import { END_SIGNALS, HS200, madeWith } from './bridge/machine.ts';
import { checkStick } from './bridge/stick.ts';
import { SYSTEM } from './bridge/system.ts';
import { assembleDisk, dataBytes, hashDisk } from './image/assemble.ts';
import { type Lock, take } from './lock.ts';
import { isLeftBehind, isLinked, linkPrinter, movePrinters, noteReset, unlinkPrinter } from './move-printers.ts';
import { ending, getNative, nativeAsset, nativeDir, NATIVE_FILES, type NativeParts, readNativeParts, systemName } from './native.ts';
import { mb, progress } from './progress.ts';
import { untilRead } from './terminal.ts';
import { check, type Program, rollback, update, UpdateCheck } from './update.ts';
import { checkPair, download, machineDir, packAsset, parsePacks, QEMU_FILES, recipeAsset, RELEASES } from './verify/packs.ts';

const ROOT = resolve(import.meta.dir, '..');
const LIST = join(ROOT, 'web/src/disk/published-packs.json');
const DOWNLOAD_MS = 30 * 60_000;
const PARALLEL_READS = 4;
const LOCK_POLL_MS = 300;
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
  /** For the kept printers. Default: `dir`. */
  printers?: string;
  /** Where they were kept by v1.0.0, see move-printers.ts. */
  before?: string;
  /** Why they are in `dir`, told once. */
  stay?: string;
  /** What makes the program take another directory, for messages. */
  elsewhere?: string;
  list: string;
  /** The built page. Without it the page is built from the clone. */
  site?: string;
  /** The native QEMU of a clone. */
  qemu?: string;
  /** The native QEMU that the executable downloads. It has the native way only on a system with one. */
  native?: NativeParts | undefined;
  /** The executable, which can be updated. */
  program?: Program;
  /** Arguments that make this program the bridge. */
  bridge?: readonly string[];
}

const CLONE: Place = { command: 'bun tools/local.ts', dir: join(ROOT, 'build/local'), list: LIST, qemu: join(ROOT, 'build/native/qemu-system-arm') };
/** Switches the look for a newer version off, with any text in it. */
const NO_CHECK = 'AD5M_NO_UPDATE_CHECK';

/** A clone can build it. */
const hasNative = ({ site, native }: Place): boolean => site === undefined || native !== undefined;

/** The page of the browser way. Fixed, because its address is where the browser keeps the printers. Below the ports that systems hand out. */
export const BROWSER_PORT = 17325;
/** For the program at a taken port to say what it is. A busy computer needs more than a second. */
const OURS_MS = 10_000;
/** How local.js begins. */
const LOCAL_JS = 'globalThis.AD5M_LOCAL = ';

/** Throws with words for the user if `port` of 127.0.0.1 is taken. `keepsPrinters`: the browser has them under this port. */
export async function needPort(port: number, keepsPrinters = true): Promise<void> {
  const probe = createServer();
  const failed = await new Promise<NodeJS.ErrnoException | null>((done) => {
    probe.once('error', done);
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(null)));
  });
  if (!failed) return;
  if (failed.code !== 'EADDRINUSE') throw new Error(`Port ${port} of 127.0.0.1 cannot be used: ${failed.code ?? failed.message}. Choose another one with --port N.`);
  const url = `http://127.0.0.1:${port}/`;
  const ours = await fetch(`${url}local.js`, { redirect: 'error', signal: AbortSignal.timeout(OURS_MS) }).then(startsLikeOurs, () => false);
  if (!keepsPrinters) throw new Error(`Port ${port} of 127.0.0.1 is taken. End the program that has it, choose another one with --port N, or leave --port out for a free one.`);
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

const usage = (place: Place): string => {
  const { command, program } = place;
  const native = hasNative(place);
  return `Usage: ${command} ${native ? '[--browser] ' : ''}[VERSION] ${native ? '[--printer NAME | --new] [--fresh] [--reset] [--usb PATH]... [--net] ' : ''}[--ota FILE] [--release DIR] ${native ? '[--qemu FILE] ' : ''}[--port N]${program === undefined ? '' : ` [--no-update-check]\n       ${command} update [--check | --rollback]\n       ${command} --version | --licences`}`;
};

const help = (place: Place): string => {
  const native = hasNative(place);
  const rows: (readonly [string, string, boolean?])[] = [
    ['VERSION', 'firmware: 5.2.0, if not given, or 5.1.9'],
    ['--browser', `QEMU runs in the browser${place.site === undefined ? ' and needs no build' : ''}`, native],
    ['--port N', `port of the page. If not given: ${native ? `with --browser ${BROWSER_PORT}, else a free one` : BROWSER_PORT}`],
    ['', `${native ? 'With --browser the' : 'The'} browser keeps your printers per port: use the same one each time`],
    ['--ota FILE', 'the official update package from this file, instead of a download'],
    ['--release DIR', 'our files from this directory, for a release that is not published'],
    ['--printer NAME', 'go on with this kept printer; the start lists the names', native],
    ['--new', 'a new printer beside the kept ones', native],
    ['--fresh', 'start from the factory state and keep nothing', native],
    ['--reset', 'delete the kept printer, then start', native],
    ['--usb PATH', 'USB stick in the port at power on: files, folders or one raw .img', native],
    ['--net', 'network of the printer, which only this computer reaches', native],
    ['--qemu FILE', 'another native qemu-system-arm, with its qemu-img beside it', native],
    ['--no-update-check', `do not look for a newer version; ${NO_CHECK}=1 in the environment does the same`, place.program !== undefined],
    ['--licences', 'print the licences', place.site !== undefined],
    ['--version', 'print the version', place.program !== undefined],
    ['--help', 'this text'],
  ];
  return `${usage(place)}

Runs the emulated printer with its official firmware. Ctrl-C ends it.

${rows.filter(([, , shown]) => shown !== false).map(([name, text]) => `  ${name.padEnd(18)}${text}`).join('\n')}${place.program === undefined ? '' : `

  update            install the latest version; upgrade is the same
  update --check    only tell whether there is a newer one
  update --rollback return to the version before the last update`}

Files: ${place.dir}${place.printers === undefined || place.printers === place.dir ? '' : `
Printers: ${place.printers}`}
More: https://github.com/maci0/ad5m-emulator/blob/main/docs/running.md`;
};

export async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const part of Bun.file(path).stream()) hash.update(part);
  return hash.digest('hex');
}

async function matches(path: string, want: PinnedFile): Promise<boolean> {
  return existsSync(path) && statSync(path).size === want.size && (await sha256(path)) === want.sha256;
}

/** Throws with words for the user if nothing can be written to `dir`. */
function needPlace(dir: string, { elsewhere }: Place, mode?: number): void {
  try {
    mkdirSync(dir, { recursive: true, mode });
    accessSync(dir, constants.W_OK);
  } catch (e) {
    throw new Error(`Nothing can be written to ${dir}: ${(e as NodeJS.ErrnoException).code}.${elsewhere === undefined ? '' : ` ${elsewhere} names another place.`}`);
  }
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

/** Name of the official package in the display. */
const OTA = 'ota';

/** Downloads the official package. Every chunk is checked by the reader. */
export async function fetchOta(ota: RecipeOta, part: string): Promise<void> {
  const chunks: number[] = [];
  const reader = createOtaReader(ota, {
    onTrouble: (text) => text && progress.say(text),
    onProgress: (index, bytes) => {
      chunks[index] = bytes;
      progress.at(OTA, chunks.reduce((sum, n) => sum + (n ?? 0), 0));
    },
  });
  progress.plan(OTA, ota.size);
  let from = '';
  reader.subscribe(({ active }) => {
    if (active && active.label !== from) progress.say(`Downloading the official package, ${mb(ota.size)}: ${from = active.label}`);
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
  } catch (e) {
    if (!(e instanceof OtaUnavailableError)) throw e;
    throw new Error(`The official package could not be downloaded.${e.refused.map((r) => `\n  ${r.source.label}: ${r.reason}`).join('')}\n${e.refused.every((r) => r.wrongBytes) ? '' : 'Is this computer online? '}If you have the package as a file: --ota FILE`);
  } finally {
    await file.close();
  }
}

const FORGE_X_PATH = `ota/${FORGE_X.name}`;

/**
 * Forge-X in `dir` for a stick of the page, which cannot load it from GitHub itself. While it is downloaded, all who ask
 * get what has come and then the rest as it comes: the page gives up a file that sends nothing.
 */
export function forgeX(dir: string, want: PinnedFile = FORGE_X, link: string = FORGE_X.link): () => Promise<Blob | ReadableStream<Uint8Array>> {
  const path = join(dir, FORGE_X.name);
  let now: Arriving | null = null;
  return async () => {
    if (!now && await matches(path, want)) return Bun.file(path);
    if (!now) {
      const mine = now = new Arriving(want.size, (onPart) => alone(dir, () => keep(path, want, async (part) => {
        needSpace(dir, want.size + SPARE_BYTES);
        progress.say(`Downloading ${FORGE_X.label}, ${mb(want.size)}, from GitHub`);
        await Bun.write(part, await download(link, want, DOWNLOAD_MS, undefined, onPart));
      })));
      const over = () => void (now = null);
      mine.end.then(over, (e: unknown) => {
        over();
        // A failure before the first byte is told by the server of the page.
        if (mine.some) console.error(e instanceof Error ? e.message : String(e));
      });
    }
    // Another program can have brought the file.
    return await now.begun() ? now.stream() : Bun.file(path);
  };
}

/** What `load` downloads, for any number of readers while it comes. */
class Arriving {
  private readonly parts: Uint8Array[] = [];
  private more = Promise.withResolvers<void>();
  readonly end: Promise<unknown>;

  constructor(private readonly size: number, load: (onPart: (part: Uint8Array) => void) => Promise<unknown>) {
    this.end = load((part) => {
      this.parts.push(part);
      this.more.resolve();
      this.more = Promise.withResolvers();
    });
  }

  get some(): boolean {
    return this.parts.length > 0;
  }

  /** True with the first bytes, false if the end came without any. Rejects if `load` does before that. */
  begun(): Promise<boolean> {
    return this.some ? Promise.resolve(true) : Promise.race([this.more.promise.then(() => true), this.end.then(() => false)]);
  }

  /**
   * From the first byte on. It ends with the last one: checking and keeping the file can take longer on a busy disk than
   * the page waits. The page checks the bytes itself, and sees by the size if `load` fails before.
   */
  stream(): ReadableStream<Uint8Array> {
    let next = 0;
    let sent = 0;
    return new ReadableStream({
      pull: async (to) => {
        if (sent >= this.size) return to.close();
        while (next === this.parts.length) {
          if (await Promise.race([this.more.promise.then(() => false), this.end.then(() => true, () => true)]) && next === this.parts.length) return to.close();
        }
        const part = this.parts[next++]!;
        sent += part.length;
        to.enqueue(part);
      },
    });
  }
}

export interface Source {
  list: PublishedPacks;
  /** URL of the directory that has the files, with a slash at its end. */
  base: string;
  /** The same for the directory of all releases. Default: those on GitHub. */
  releases?: string | undefined;
  /** For tests. */
  retryAfterMs?: FetchBytesOptions['retryAfterMs'];
}

/** Throws with words for the user if nothing is published yet. */
export function openSource(release?: string, list = LIST, releases = RELEASES): Source {
  const from = release === undefined ? list : join(release, 'published-packs.json');
  if (!existsSync(from)) throw new Error(`${from} not found. --release takes a directory made by tools/verify/packs.ts stage.`);
  let packs: PublishedPacks;
  try {
    packs = parsePacks(readFileSync(from, 'utf8'));
  } catch (e) {
    throw new Error(`${from} is damaged: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (packs.packs.length === 0) {
    throw new Error('No release with the base pack is published yet, so there is nothing to download.\nWith files of your own, from tools/verify/packs.ts stage: --release DIR');
  }
  return { list: packs, releases, base: release === undefined ? `${releases}${packs.release}/` : `${pathToFileURL(resolve(release)).href}/` };
}

export interface Files {
  pack: PublishedPack;
  recipe: DiskRecipe;
  basePack: string;
  ota: string;
}

/** `name` of the release at `path`, from there or downloaded. */
async function getAsset({ base, retryAfterMs }: Source, name: string, want: PinnedFile, dir: string, path = join(dir, name)): Promise<string> {
  return keep(path, want, async (part) => {
    needSpace(dir, want.size + SPARE_BYTES);
    progress.plan(name, want.size);
    progress.say(`Getting ${name}, ${mb(want.size)}`);
    if (base.startsWith('file:')) return writeFileSync(part, await download(base + name, want, DOWNLOAD_MS));
    const data = await fetchBytes(base + name, {
      size: want.size, sha256: want.sha256, retryAfterMs, onProgress: (done) => progress.at(name, done), onTrouble: (text) => text && progress.say(text),
    }).catch((e: unknown) => {
      throw new Error(`${e instanceof Error ? e.message : String(e)}\nIs this computer online? Then try again: what is already in ${dir} is kept.`);
    });
    writeFileSync(part, new Uint8Array(data));
  });
}

async function getRecipe(source: Source, pack: PublishedPack, dir: string): Promise<DiskRecipe> {
  mkdirSync(dir, { recursive: true });
  return JSON.parse(readFileSync(await getAsset(source, recipeAsset(pack.version), pack.recipe, dir), 'utf8')) as DiskRecipe;
}

function packOf({ list }: Source, version: string): PublishedPack {
  const pack = list.packs.find((p) => p.version === version);
  if (!pack) throw new Error(`Firmware ${version} is not in the release. It has ${list.packs.map((p) => p.version).join(' and ')}.`);
  return pack;
}

/** Recipe, base pack and package of a version in `dir`, from there or downloaded. */
export async function getFiles(source: Source, version: string, dir: string, ota?: string): Promise<Files> {
  const pack = packOf(source, version);
  mkdirSync(dir, { recursive: true });
  const recipePath = await getAsset(source, recipeAsset(version), pack.recipe, dir);
  const basePack = await getAsset(source, packAsset(version), pack.pack, dir);
  const text = readFileSync(recipePath);
  checkPair(version, text, readFileSync(basePack));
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
export async function getMachine(source: Source, parts: readonly (keyof typeof QEMU_FILES)[], dir: string): Promise<Record<string, string>> {
  const { qemu } = source.list;
  if (!qemu) throw new Error('The release has no QEMU build and no eboard bootloader.');
  const got: Record<string, string> = {};
  for (const part of parts) {
    const name = QEMU_FILES[part];
    got[name] = await getAsset(source, name, qemu[part], dir);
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
  progress.say(`Writing the disk, ${mb(dataBytes(recipe))}`);
  try {
    const { sha256: sha } = await assembleDisk(recipe, Bun.file(basePack), Bun.file(ota), part);
    renameSync(part, path);
    writeFileSync(note, says(sha));
  } finally {
    rmSync(part, { force: true });
  }
  return path;
}

/** The disk that a printer writes to. The name has the recipe of the factory disk it was made from. */
export const keptDisk = (dir: string, pack: PublishedPack): string => join(dir, `kept-${pack.version}-${recipeName(pack)}.img`);

/** All of a version, also those made from an earlier release. The one used last comes first. Of one name only that of the first directory. */
export function keptDisks(dirs: string | readonly string[], version: string): string[] {
  const found = new Map<string, string>();
  const [first, ...rest] = [dirs].flat();
  for (const dir of [first!, ...rest]) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) if (!(dir !== first && isLeftBehind(first!, f)) && f.startsWith(`kept-${version}-`) && f.endsWith('.img') && !found.has(f) && existsSync(join(dir, f))) found.set(f, join(dir, f));
  }
  return [...found.values()].sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

const nameOf = (path: string): string => /-([^-]+)\.img$/.exec(path)![1]!;

/** The disk to start with: the one that is asked for, else that of the printer used last, else a new one for `pack` in the first directory. Of several, a reset needs the name. */
export function choosePrinter(dirs: string | readonly string[], pack: PublishedPack, want: { printer?: string | undefined; anew?: boolean; reset?: boolean }): string {
  const all = keptDisks(dirs, pack.version);
  const dir = [dirs].flat()[0]!;
  const own = keptDisk(dir, pack);
  if (want.anew) {
    if (all.some((p) => nameOf(p) === nameOf(own))) throw new Error(`A printer from this release is kept already, from ${describe(own)}. One release has one kept printer per version.\nGo on with it: --printer ${nameOf(own)}. Delete it and start anew: --printer ${nameOf(own)} --reset`);
    return own;
  }
  if (want.printer === undefined) {
    if (want.reset && all.length > 1) throw new Error(`Several printers with firmware ${pack.version} are kept. Name the one to delete:${all.map((p) => `\n  --printer ${nameOf(p)} --reset   from ${describe(p)}`).join('')}`);
    return all[0] ?? own;
  }
  const found = all.find((p) => nameOf(p) === want.printer);
  if (!found) throw new Error(`No printer ${want.printer} with firmware ${pack.version} is kept in ${dir}.${all.length > 0 ? ` There is ${all.map(nameOf).join(' and ')}.` : ''}`);
  return found;
}

/** Date of the last change and size, for the user. */
export function describe(path: string): string {
  const { mtime, blocks } = statSync(path);
  const two = (n: number) => String(n).padStart(2, '0');
  const day = `${mtime.getFullYear()}-${two(mtime.getMonth() + 1)}-${two(mtime.getDate())}`;
  return `${day} ${two(mtime.getHours())}:${two(mtime.getMinutes())}, ${mb(blocks * 512)}`;
}

/** Deletes one printer, and says which. */
export function reset(path: string, version: string): void {
  if (!existsSync(path)) return console.log(`Firmware ${version} has no kept disk.`);
  console.log(`Deleting the kept disk of firmware ${version} from ${describe(path)}: ${path}`);
  rmSync(path);
  rmSync(madeWith(path), { force: true });
}

/** Resets the printer that is asked for, and returns the disk to start with: that of another printer, else a new one. */
export function startAnew(dirs: readonly string[], pack: PublishedPack, printer: string | undefined): string {
  const path = choosePrinter(dirs, pack, { printer, reset: true });
  const [, before] = dirs;
  if (before !== undefined && existsSync(path)) noteReset(before, path, basename(path));
  reset(path, pack.version);
  if (before !== undefined) unlinkPrinter(before, path, basename(path));
  return choosePrinter(dirs, pack, {});
}

/** Every emulator of the list but the present one, and where its files come from. Its packs can all be those of the present release. */
export function olderEmulators({ list, releases = RELEASES, retryAfterMs }: Source, dir: string): { source: Source; dir: string }[] {
  const seen = new Set(list.qemu && [machineDir(list.qemu)]);
  return (list.earlier ?? []).flatMap((one) => {
    if (!one.qemu || seen.has(machineDir(one.qemu))) return [];
    seen.add(machineDir(one.qemu));
    return [{ source: { list: one, base: `${releases}${one.release}/`, releases, retryAfterMs }, dir: join(dir, String(one.release)) }];
  });
}

/** A pack that the program can still get, and where from. */
export interface Older {
  source: Source;
  pack: PublishedPack;
  /** For its files, whose names are the same in every release. */
  dir: string;
}

/** All packs of the list but `pack`: those of its other versions, then those of earlier releases. */
export function others({ list, base, releases = RELEASES }: Source, pack: PublishedPack, dir: string): Older[] {
  const { earlier = [], ...now } = list;
  const seen = new Set([recipeName(pack)]);
  const all: Older[] = [];
  for (const one of [now, ...earlier]) {
    const from = one === now ? { source: { list: now, base }, dir } : { source: { list: one, base: `${releases}${one.release}/`, releases }, dir: join(dir, String(one.release)) };
    for (const p of one.packs) {
      if (seen.has(recipeName(p))) continue;
      seen.add(recipeName(p));
      all.push({ ...from, pack: p });
    }
  }
  return all;
}

/** The recipe of the base that a kept disk was made from, or null with words for the user if it cannot be had. */
export async function recipeOf(path: string, { pack, recipe }: Pick<Files, 'pack' | 'recipe'>, older: readonly Older[]): Promise<DiskRecipe | null> {
  if (nameOf(path) === recipeName(pack)) return recipe;
  const from = older.find((o) => o.pack.version === pack.version && recipeName(o.pack) === nameOf(path));
  try {
    if (from) return await getRecipe(from.source, from.pack, from.dir);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
  }
  console.error('The recipe of this disk could not be had. It runs, but the page cannot tell what add-ons its base system takes, and refuses them.');
  return null;
}

/** Says `text` at the first start with it. */
export function tellOnce(dir: string, text: string): void {
  const told = join(dir, 'told-printers');
  if (existsSync(told) && readFileSync(told, 'utf8') === text) return;
  console.log(text);
  writeFileSync(told, text);
}

/** Holds the kept disks of `version`, or throws if another process has them. */
export async function hold(dir: string, version: string): Promise<Lock> {
  const lock = await take(dir, version);
  if (!lock) throw new Error(`Firmware ${version} runs already with the kept disk in ${dir}. End that one first, or add --fresh to start one that keeps nothing.`);
  return lock;
}

/** Runs `work`, which makes files in `dir`, when no other process does. */
export async function alone<T>(dir: string, work: () => Promise<T>): Promise<T> {
  let lock = await take(dir, 'files');
  if (!lock) console.log('Another start is getting its files. This one goes on after it.');
  for (; !lock; lock = await take(dir, 'files')) await Bun.sleep(LOCK_POLL_MS);
  try {
    return await work();
  } finally {
    lock.release();
  }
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

type SiteFile = Blob | (() => Promise<Blob | ReadableStream<Uint8Array>>);

/** Runs once for all who wait, and again after a failure. */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | null = null;
  return () => made ??= make().catch((e: unknown) => {
    made = null;
    throw e;
  });
}

/** What tools/local-site.config.ts takes from the server. */
const localJs = (release: { list: PublishedPacks; machine?: string; installers: Record<string, string>; updates?: boolean }): Blob =>
  new Blob([`${LOCAL_JS}${JSON.stringify(release)};\n`], { type: 'text/javascript' });

/** The recipe as the page gets it. It names the disks in the browser, so it must stay the same for a pack, byte for byte. */
function localRecipe(pack: PublishedPack, recipe: DiskRecipe): { text: Blob; entry: PublishedPack; otaPath: string } {
  const otaPath = `ota/${pack.version}.tgz`;
  const sources = [{ id: 'local', label: 'This computer', url: otaPath, kind: 'local' as const }];
  const local: DiskRecipe = { ...recipe, ota: { ...recipe.ota, sources } };
  const text = Buffer.from(JSON.stringify(local));
  // The page knows the disk by the recipe of the release, and checks the one it gets.
  const served = { size: text.length, sha256: createHash('sha256').update(text).digest('hex') };
  return { text: new Blob([text], { type: 'application/json' }), entry: { ...pack, served }, otaPath };
}

/**
 * The files that the page finds beside it, by path. local.js is for tools/local-site.config.ts. `older` with their
 * recipes are for printers that the browser keeps: the page does not offer them, and the rest is loaded when it asks.
 * So are the emulators of `before`, for saved printers and links.
 */
export function siteFiles({ pack, recipe, basePack, ota }: Files, machine: Record<string, string>, list: PublishedPacks,
  older: readonly { from: Older; recipe: DiskRecipe }[] = [], newer: UpdateCheck | null = null, before: ReturnType<typeof olderEmulators> = []): Map<string, SiteFile> {
  const dir = machineDir(list.qemu!);
  const own = localRecipe(pack, recipe);
  const files = new Map<string, SiteFile>([
    [`${packDir(pack)}recipe.json`, own.text],
    [`${packDir(pack)}base.pack`, Bun.file(basePack)],
    [own.otaPath, Bun.file(ota)],
    [FORGE_X_PATH, forgeX(dirname(ota))],
    ...Object.entries(machine).map(([name, path]): [string, Blob] => [dir + name, Bun.file(path)]),
  ]);
  const earlier = new Map<string | null, PublishedRelease>();
  const releaseOf = ({ release, qemu }: PublishedRelease): PublishedRelease => {
    const one = earlier.get(release) ?? { release, packs: [], sources: [], ...(qemu && { qemu }) };
    earlier.set(release, one);
    return one;
  };
  for (const { from, recipe: old } of older) {
    const { source, pack: p } = from;
    const local = localRecipe(p, old);
    const get = once(() => {
      const have = p.version === pack.version ? ota : undefined;
      return alone(from.dir, () => getFiles(source, p.version, from.dir, have));
    });
    files.set(`${packDir(p)}recipe.json`, local.text);
    files.set(`${packDir(p)}base.pack`, async () => Bun.file((await get()).basePack));
    if (!files.has(local.otaPath)) files.set(local.otaPath, async () => Bun.file((await get()).ota));
    releaseOf(source.list).packs.push(local.entry);
  }
  for (const { source, dir: to } of before) {
    const { qemu } = releaseOf(source.list);
    const parts = once(() => {
      mkdirSync(to, { recursive: true });
      return alone(to, () => getMachine(source, ['js', 'wasm', 'bootloader'], to));
    });
    for (const name of Object.values(QEMU_FILES)) files.set(machineDir(qemu!) + name, async () => Bun.file((await parts())[name]!));
  }
  const release = { list: { ...list, packs: [own.entry], earlier: [...earlier.values()] }, machine: dir, updates: newer !== null,
    installers: { [`Adventurer5MPro-${pack.version}.tgz`]: own.otaPath, [FORGE_X.name]: FORGE_X_PATH } };
  files.set('local.js', localJs(release));
  if (newer) files.set(UPDATE_JSON, updateJson(newer));
  return files;
}

/** What web/src/ui/newer.ts asks for. */
const UPDATE_JSON = 'update.json';
const updateJson = (check: UpdateCheck) => async (): Promise<Blob> => new Blob([JSON.stringify({ newer: check.newer })], { type: 'application/json' });

/** The recipes of `all`. One that cannot be had is left out with words for the user: only a printer in the browser may miss it. */
async function recipesOf(all: readonly Older[]): Promise<{ from: Older; recipe: DiskRecipe }[]> {
  const found = await Promise.all(all.map(async (from) => {
    try {
      return [{ from, recipe: await getRecipe(from.source, from.pack, from.dir) }];
    } catch (e) {
      console.error(`Printers with firmware ${from.pack.version} from release ${releaseName(from.source.list.release!)} cannot start this time: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  }));
  return found.flat();
}

/** Makes the total of the display: what a start needs and `dir` does not have. Of a package that the user has nothing is planned. */
async function plan(source: Source, version: string, { dir, ota, parts, native }: { dir: string; ota: string | undefined; parts: readonly (keyof typeof QEMU_FILES)[]; native?: NativeParts | undefined }): Promise<void> {
  const pack = packOf(source, version);
  const recipe = await getRecipe(source, pack, dir);
  const add = (name: string, { size }: { size: number }, path = join(dir, name)) => {
    if (!existsSync(path) || statSync(path).size !== size) progress.plan(name, size);
  };
  if (native) for (const name of NATIVE_FILES) add(nativeAsset(name, systemName()), native.files[name], join(nativeDir(dir, native), name + ending(systemName())));
  add(packAsset(version), pack.pack);
  for (const part of parts) if (source.list.qemu) add(QEMU_FILES[part], source.list.qemu[part]);
  if (ota === undefined) add(OTA, recipe.ota, join(dir, `ota-${version}.tgz`));
}

async function browser(source: Source, version: string, { dir, site }: Place, port: number, newer: UpdateCheck | null, ota?: string): Promise<number> {
  const more = await alone(dir, async () => {
    await plan(source, version, { dir, ota, parts: ['js', 'wasm', 'bootloader'] });
    const files = await getFiles(source, version, dir, ota);
    const machine = await getMachine(source, ['js', 'wasm', 'bootloader'], dir);
    return siteFiles(files, machine, source.list, await recipesOf(others(source, files.pack, dir)), newer, olderEmulators(source, dir));
  }).finally(() => progress.end());
  const built = site ?? buildSite(dir, join(import.meta.dir, 'local-site.config.ts'));
  let page: ReturnType<typeof servePage>;
  try {
    page = servePage(built, port, more);
  } catch (e) {
    // Another program can have taken it since the first look.
    if (port !== 0) await needPort(port);
    throw e;
  } finally {
    if (site === undefined) rmSync(built, { recursive: true });
  }
  const signalled = new Promise<void>((done) => {
    for (const name of END_SIGNALS) process.on(name, () => done());
  });
  const url = `http://127.0.0.1:${page.port}/`;
  console.log(`Open ${url} and choose "Run the real firmware". ${url}#run starts it at once.\nCtrl-C ends the server.`);
  await signalled;
  await page.stop(true);
  return 0;
}

/** `update` and its options. */
async function updating(args: string[], { command, program }: Place): Promise<number> {
  let v;
  try {
    v = parseArgs({ args, options: { check: { type: 'boolean', default: false }, rollback: { type: 'boolean', default: false } } }).values;
  } catch {
    v = null;
  }
  if (!v || v.check && v.rollback) {
    console.error(`Usage: ${command} update [--check | --rollback]`);
    return 2;
  }
  if (!program) throw new Error('This is a clone of the source, which this command does not change. Bring it up to date with: git pull');
  try {
    await (v.check ? check : v.rollback ? rollback : update)(program);
  } finally {
    progress.end();
  }
  return 0;
}

/** The native QEMU of the executable. A release directory can have it, and its own list of it. */
async function fetchNative({ native, command }: Place, { base, releases = RELEASES, retryAfterMs }: Source, dir: string, release?: string): Promise<string> {
  const system = systemName();
  try {
    if (!native) throw new Error(`There is no native QEMU for this system (${system}).`);
    const from = release !== undefined && existsSync(join(release, nativeAsset(NATIVE_FILES[0], system))) ? base : `${releases}${native.release}/`;
    const source = { base: from, retryAfterMs } as Source;
    return await getNative(native, system, dir, (asset, want, path) => getAsset(source, asset, want, dir, path));
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : String(e)}\nThe printer can run in your browser instead, slower: ${command} --browser`);
  }
}

async function main(argv: string[], place: Place): Promise<number> {
  if (argv[0] === 'update' || argv[0] === 'upgrade') return updating(argv.slice(1), place);
  const text = { type: 'string' } as const;
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { browser: { type: 'boolean', default: false }, fresh: { type: 'boolean', default: false }, reset: { type: 'boolean', default: false }, new: { type: 'boolean', default: false }, printer: text, usb: { ...text, multiple: true }, net: { type: 'boolean', default: false }, ota: text, release: text, port: text, qemu: text, 'no-update-check': { type: 'boolean', default: false }, version: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false } } });
  } catch (e) {
    // The advice at the end is about names that begin with "-", which nothing here takes.
    console.error(`${(e as Error).message.split(/\s+To specify /)[0]}\n${usage(place)}`);
    return 2;
  }
  const { values: v, positionals } = parsed;
  const version = positionals[0] ?? '5.2.0';
  const inBrowser = v.browser || !hasNative(place);
  if (v.help) {
    console.log(help(place));
    return 0;
  }
  if (v.version) {
    console.log(place.program ? `ad5m-emulator ${place.program.version}` : 'A clone of the source. "git describe" names its version.');
    return 0;
  }
  const port = v.port === undefined ? (inBrowser ? BROWSER_PORT : 0) : portOf(v.port);
  // An empty variable in a script. As a path it would mean the current directory.
  const empty = (['ota', 'release', 'printer', 'usb', 'qemu'] as const).find((name) => [v[name]].flat().includes(''));
  const wrong = empty !== undefined ? `--${empty}: the value is missing` : positionals.length > 1 ? `Only one firmware version at a time, not ${positionals.join(' and ')}` : !/^\d+\.\d+\.\d+$/.test(version) ? `Not a firmware version: ${version}` : port === null ? `--port: ${v.port === '' ? 'the number is missing' : `${v.port} is no port`}` : null;
  if (wrong !== null || port === null) {
    console.error(`${wrong}\n${usage(place)}`);
    return 2;
  }
  // What the user has to do comes before any download.
  const source = openSource(v.release, place.list, place.program && `${place.program.releases}/download/`);
  const pack = packOf(source, version);
  const native = (['fresh', 'reset', 'new', 'printer', 'usb', 'net', 'qemu'] as const).find((name) => v[name] !== undefined && v[name] !== false);
  if (inBrowser && native) {
    const page = native === 'net' || native === 'qemu' ? '' : native === 'usb' ? ' On the page the stick is under "Controls".' : ' On the page your printers and "Reset to factory state" are in the start panel.';
    throw new Error(`--${native} is for the native machine${v.browser ? ', without --browser' : `, and there is none for this system yet (${systemName()})`}.${page}`);
  }
  if (v.new && (v.printer !== undefined || v.fresh || v.reset) || v.printer !== undefined && v.fresh) throw new Error('--new, --printer and --fresh exclude each other, and a new printer needs no --reset.');
  if (port !== 0) await needPort(port, inBrowser);
  const stick = v.usb ? checkStick(v.usb) : 0;
  if (v.ota !== undefined && !existsSync(v.ota)) throw new Error(`--ota: ${v.ota} not found`);
  if (v.qemu !== undefined) for (const path of [v.qemu, join(dirname(v.qemu), `qemu-img${extname(v.qemu)}`)]) {
    if (!existsSync(path)) throw new Error(`--qemu: ${path} not found`);
  }
  if (!inBrowser && place.site === undefined && !existsSync(v.qemu ?? place.qemu!)) throw new Error('The native QEMU is not built yet. Build it once:\n  scripts/build-native.sh\nOr run it in the browser, which needs no build: bun tools/local.ts --browser');
  if (place.site === undefined && !existsSync(join(ROOT, 'web/node_modules'))) throw new Error('The page needs its packages once:\n  bun install --frozen-lockfile --cwd web');
  const { dir } = place;
  needPlace(dir, place);
  const newer = place.program && !v['no-update-check'] && !process.env[NO_CHECK] ? new UpdateCheck(place.program, dir) : null;
  newer?.start();
  if (inBrowser) {
    if (!v.browser) console.log(`There is no native QEMU for this system yet (${systemName()}), so QEMU runs in your browser.`);
    return browser(source, version, place, port, newer, v.ota);
  }
  const scratch = place.site === undefined ? join(ROOT, '.scratch') : dir;
  mkdirSync(scratch, { recursive: true });
  if (v.usb) needSpace(scratch, stick + SPARE_BYTES);
  if (SYSTEM === 'linux' && !v.fresh && !Bun.which('flock')) throw new Error('The program flock is missing; it comes with util-linux. With --fresh the start works without it, but keeps nothing.');
  let { printers = dir, before, stay } = place;
  if (before !== undefined && isLinked(before)) [printers, before, stay] = [before, undefined, `Printers are kept in ${before}, which is a link of yours.`];
  const printerDirs = before === undefined ? [printers] : [printers, before];
  if (!v.fresh || v.reset) {
    needPlace(printers, place, printers === dir ? undefined : 0o700);
    for (const path of [...printerDirs].reverse()) await hold(path, version);
    if (before !== undefined) await movePrinters({ from: before, to: printers, held: version });
    if (stay !== undefined) tellOnce(dir, stay);
  }
  let kept: string | null = null;
  if (!v.fresh || v.reset) {
    kept = v.reset ? startAnew(printerDirs, pack, v.printer) : choosePrinter(printerDirs, pack, { printer: v.printer, anew: v.new });
  }
  const { files, iap, disk, qemu } = await alone(dir, async () => {
    console.log('Checking the files');
    const own = v.qemu === undefined ? place.qemu : resolve(v.qemu);
    await plan(source, version, { dir, ota: v.ota, parts: ['bootloader'], native: own === undefined ? place.native : undefined });
    const qemu = own ?? await fetchNative(place, source, dir, v.release);
    const files = await getFiles(source, version, dir, v.ota);
    const { [QEMU_FILES.bootloader]: iap } = await getMachine(source, ['bootloader'], dir);
    return { files, iap, disk: await getDisk(files, dir), qemu };
  }).finally(() => progress.end());
  const controllers = await readControllers(disk);
  const mcus = join(dir, `control-${version}`);
  rmSync(mcus, { recursive: true, force: true });
  mkdirSync(mcus);
  writeFileSync(join(mcus, 'Mainboard-0.bin'), controllers.mainboard);
  writeFileSync(join(mcus, 'Eboard-0.hex'), controllers.eboard);
  const keep: string[] = [];
  let recipe: DiskRecipe | null = files.recipe;
  if (!v.fresh && kept !== null) {
    for (const other of keptDisks(printerDirs, version)) {
      if (other !== kept) console.log(`Also kept: the printer from ${describe(other)}. Go on with it: --printer ${nameOf(other)}`);
    }
    if (existsSync(kept)) {
      const own = nameOf(kept) === recipeName(files.pack);
      console.log(`Going on with the disk from ${describe(kept)}, printer ${nameOf(kept)}. ${own ? 'Factory state: --reset' : 'It was made from another release and keeps its base. A new printer from the present one: --new'}`);
      // Used last, even if it writes nothing.
      utimesSync(kept, new Date(), new Date());
      recipe = await recipeOf(kept, files, others(source, files.pack, dir));
      const warning = await controllerWarning(controllers, () => readControllers(kept));
      if (warning) console.error(warning);
    } else console.log(`What the printer writes is kept in ${kept}. Factory state: --reset`);
    needSpace(dirname(kept), (existsSync(kept) ? 0 : dataBytes(files.recipe)) + SPARE_KEPT_BYTES);
    keep.push('--keep', kept, '--seed');
  }
  const code = live([disk, '--mcus', mcus, '--iap', iap!, '--flash-boot', '--port', String(port), ...(recipe?.add_ons === true ? [] : ['--no-add-ons']), ...(recipe?.forge_x_usb === true ? [] : ['--no-forge-x-usb']), '--emmc', HS200, '--timed', '--cpu-speed', ...keep, ...(v.net ? ['--net'] : []), ...(v.usb ?? []).flatMap((p) => ['--usb', p]), '--qemu', qemu, ...(place.site === undefined ? [] : ['--site', place.site])],
  { scratch, bridge: place.bridge, more: place.site === undefined ? undefined : new Map<string, SiteFile>([['local.js', localJs({ list: source.list, installers: {}, updates: newer !== null })], ...(newer ? [[UPDATE_JSON, updateJson(newer)] as const] : [])]) });
  return code.catch(async (e: unknown) => {
    if (port !== 0) await needPort(port, false);
    throw e;
  }).finally(() => {
    if (before !== undefined && kept !== null) linkPrinter(before, kept, basename(kept));
  });
}

/** Runs the command line and ends the process. */
export async function run(place: Place): Promise<never> {
  try {
    process.exit(await main(process.argv.slice(2), place));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    await untilRead();
    process.exit(1);
  }
}

if (import.meta.main) await run(CLONE);
