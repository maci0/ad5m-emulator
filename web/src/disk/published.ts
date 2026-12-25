// The base packs of the public site, for the `firmware` option of the source
// picker. published-packs.json pins them; tools/verify/packs.ts puts the files
// into the site.
// SPDX-License-Identifier: GPL-2.0-or-later

import list from "./published-packs.json" with { type: "json" };
import { sha256Hex } from "../fetch-bytes";
import type { FirmwareRef } from "./source-state";

/** The page that everyone can open. It has the released machines and packs that links name. */
export const PUBLIC_PAGE = "https://maci0.github.io/ad5m-emulator/";

export interface PinnedFile {
  size: number;
  sha256: string;
}

export interface PublishedPack {
  version: string;
  recipe: PinnedFile;
  pack: PinnedFile;
  /** The recipe as tools/local.ts serves it, with the package from this computer. */
  served?: PinnedFile;
}

/** What a live machine loads. `wasm` and `js` work only as a pair. */
export interface PublishedQemu {
  wasm: PinnedFile;
  js: PinnedFile;
  /** eboard_iap_64k.bin, built from firmware/. */
  bootloader: PinnedFile;
  /** Mode of the eMMC of new machines, see vm/power-on.ts. Missing: this QEMU does not know the property. */
  emmc?: string;
  /** Every new start has PowerOn.timed. Missing: this QEMU does not know the properties. timedOf() refuses false; the list is JSON, whose type is boolean. */
  timed?: boolean;
  /** Every new start has PowerOn.cpuSpeed. Missing: this QEMU does not know the property. cpuSpeedOf() refuses false. */
  cpuSpeed?: boolean;
}

export interface PublishedRelease {
  /** Tag of the release that holds the files. */
  release: string | null;
  /** Commit of the public repository with the source of what we built. */
  commit?: string;
  packs: PublishedPack[];
  /** Files with the source code of the packs and of QEMU, in the same release. */
  sources: (PinnedFile & { name: string })[];
  qemu?: PublishedQemu;
}

/** The number of a release for people. The tags of the first four are other names, which addresses keep. */
export const releaseName = (tag: string): string => tag.replace(/^machine-([1-4])$/, "v0.$1.0");

/** Directory of a pack that a link names, which can be one of an earlier release. */
export const packDirOf = (version: string, recipe: string): string => `firmware/${version}-${recipe}/`;

/** What a visitor loads for the emulator, in bytes; not known of one that is not published. */
export function machineBytes({ qemu }: PublishedRelease = list): number | undefined {
  return qemu && qemu.wasm.size + qemu.js.size + qemu.bootloader.size;
}

/** The current release, which the picker offers, and those kept for old links. */
export interface PublishedPacks extends PublishedRelease {
  /** The site serves their directories too, for links to a state and for the printers that visitors keep in their browser. */
  earlier?: PublishedRelease[];
  /** Emulators that others replace. Only tools/verify/packs.ts writes them, for one that goes on exactly where the other was. */
  successors?: Successor[];
}

/** Names of two emulators as their directories and links have them: 12 hex digits, made of the hashes of their files. */
export interface Successor {
  from: string;
  to: string;
}

/**
 * Directory of a pack, relative to the page. It changes with the recipe, so a
 * cached recipe never meets a newer pack.
 */
export function packDir(pack: PublishedPack): string {
  return packDirOf(pack.version, recipeName(pack));
}

/** 12 hex digits that name the recipe of a published disk in a link. */
export const recipeName = (pack: PublishedPack): string => pack.recipe.sha256.slice(0, 12);

/** The disk that this page offers for `version`, by its name in a link. */
export function offeredRecipe(version: string, from: PublishedPacks = list): string | null {
  const pack = from.packs.find((p) => p.version === version);
  return pack ? recipeName(pack) : null;
}

export function publishedFirmware(from: PublishedRelease = list): FirmwareRef[] {
  return from.packs.map((pack) => ({ version: pack.version, recipeUrl: `${packDir(pack)}recipe.json`, recipe: pack.served ?? pack.recipe }));
}

/** A pack whose files this site has. */
export interface KnownPack extends FirmwareRef {
  /** As recipeName(). */
  name: string;
  /** The release that first listed it from the top of the list down. */
  release: string | null;
  /** The source picker offers it: new printers are made with it. */
  offered: boolean;
  /** It came with an earlier release than the present one. */
  old: boolean;
  /** Size of the pack. */
  bytes: number;
}

export function knownPacks(from: PublishedPacks = list): KnownPack[] {
  const found = new Map<string, KnownPack>();
  for (const one of [from, ...(from.earlier ?? [])]) {
    const refs = publishedFirmware(one);
    one.packs.forEach((p, i) => {
      const name = recipeName(p);
      if (!found.has(name)) found.set(name, { ...refs[i]!, name, release: one.release, offered: one === from, old: one.release !== from.release, bytes: p.pack.size });
    });
  }
  return [...found.values()];
}

/** The recipe that a pack at this URL belongs to, as recipeName(). */
export const recipeAt = (packUrl: string): string | null => /\/firmware\/[^/]+-([0-9a-f]{12})\/base\.pack$/.exec(packUrl)?.[1] ?? null;

/** Directory of an emulator, as machineDir() in tools/verify/packs.ts. */
async function machineDirOf(qemu: PublishedQemu): Promise<string> {
  const name = await sha256Hex(new TextEncoder().encode([qemu.js, qemu.wasm, qemu.bootloader].map((f) => f.sha256).join("\n")));
  return `machine-${name.slice(0, 12)}/`;
}

/** The directories of all emulators that this site has, the present one first. */
export const machineDirs = (from: PublishedPacks = list): Promise<string[]> =>
  Promise.all([from, ...(from.earlier ?? [])].flatMap(({ qemu }) => (qemu ? [machineDirOf(qemu)] : [])));

/** The name of an emulator in its directory, which can have more in front of it. */
export const machineIn = (dir: string): string | null => /(?:^|\/)machine-([0-9a-f]{12})\/$/.exec(dir)?.[1] ?? null;

/**
 * Directory of the emulator that replaces the one in `dir`, or null. Only the list tells one, and only one that this
 * site has. Of several in a row it is the last one; a row without an end tells none.
 */
export async function successorOf(dir: string, from: PublishedPacks = list): Promise<string | null> {
  const first = machineIn(dir);
  if (first === null || !from.successors?.length) return null;
  const here = new Set(await machineDirs(from));
  const passed = new Set([first]);
  let last = first;
  for (;;) {
    const next = from.successors.find((s) => s.from === last)?.to;
    if (next === undefined || !here.has(`machine-${next}/`)) return last === first ? null : `machine-${last}/`;
    if (passed.has(next)) return null;
    passed.add(next);
    last = next;
  }
}

/** The pins of the emulator in this directory of the site, or null for a build that is not published. */
export async function pinsOf(dir: string, from: PublishedPacks = list): Promise<PublishedQemu | null> {
  const name = /machine-[0-9a-f]{12}\/$/.exec(dir)?.[0];
  for (const { qemu } of name === undefined ? [] : [from, ...(from.earlier ?? [])]) {
    if (qemu && await machineDirOf(qemu) === name) return qemu;
  }
  return null;
}

/** SHA-256 of the emulator in this directory if it is a published one, else null. */
export const publishedWasm = async (dir: string, from: PublishedPacks = list): Promise<string | null> => (await pinsOf(dir, from))?.wasm.sha256 ?? null;
