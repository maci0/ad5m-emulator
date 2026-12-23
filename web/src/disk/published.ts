// The base packs of the public site, for the `firmware` option of the source
// picker. published-packs.json pins them; tools/verify/packs.ts puts the files
// into the site.
// SPDX-License-Identifier: GPL-2.0-or-later

import list from "./published-packs.json";
import type { FirmwareRef } from "./source-state";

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

export interface PublishedPacks {
  /** Tag of the release that holds the files. */
  release: string | null;
  /** Commit of the public repository with the source of what we built. */
  commit?: string;
  packs: PublishedPack[];
  /** Files with the source code of the packs and of QEMU, in the same release. */
  sources: (PinnedFile & { name: string })[];
  qemu?: PublishedQemu;
}

/**
 * Directory of a pack, relative to the page. It changes with the recipe, so a
 * cached recipe never meets a newer pack.
 */
export function packDir(pack: PublishedPack): string {
  return `firmware/${pack.version}-${pack.recipe.sha256.slice(0, 12)}/`;
}

export function publishedFirmware(from: PublishedPacks = list): FirmwareRef[] {
  return from.packs.map((pack) => ({ version: pack.version, recipeUrl: `${packDir(pack)}recipe.json` }));
}
