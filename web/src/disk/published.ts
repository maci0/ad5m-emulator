// The base packs of the public site, for the `firmware` option of the source
// picker. published-packs.json pins them; tools/verify/packs.ts puts the files
// into the site.
// SPDX-License-Identifier: GPL-2.0-or-later

import list from "./published-packs.json";
import { hex } from "../vm/state-store";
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
}

/** What a live machine loads. `wasm` and `js` work only as a pair. */
export interface PublishedQemu {
  wasm: PinnedFile;
  js: PinnedFile;
  /** eboard_iap_64k.bin, built from firmware/. */
  bootloader: PinnedFile;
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

/** Directory of a pack that a link names, which can be one of an earlier release. */
export const packDirOf = (version: string, recipe: string): string => `firmware/${version}-${recipe}/`;

/** What a visitor loads for the emulator, in bytes; not known of one that is not published. */
export function machineBytes({ qemu }: PublishedRelease = list): number | undefined {
  return qemu && qemu.wasm.size + qemu.js.size + qemu.bootloader.size;
}

/** SHA-256 of the emulator in this directory if it is the published one, else null. */
export async function publishedWasm(dir: string, { qemu }: PublishedRelease = list): Promise<string | null> {
  if (!qemu) return null;
  // As machineDir() in tools/verify/packs.ts names it.
  const name = await hex(new TextEncoder().encode([qemu.js, qemu.wasm, qemu.bootloader].map((f) => f.sha256).join("\n")));
  return dir === `machine-${name.slice(0, 12)}/` ? qemu.wasm.sha256 : null;
}

/** The current release, which the picker offers, and those kept for old links. */
export interface PublishedPacks extends PublishedRelease {
  /** The site serves their directories too, so a link to a saved state still works. */
  earlier?: PublishedRelease[];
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

export function publishedFirmware(from: PublishedPacks = list): FirmwareRef[] {
  return from.packs.map((pack) => ({ version: pack.version, recipeUrl: `${packDir(pack)}recipe.json` }));
}
