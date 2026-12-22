// The assembled disk in a form that can be posted to the VM's disk worker: the
// recipe, the URL of its base pack and the whole official package.
// SPDX-License-Identifier: GPL-2.0-or-later

import { fetchBytes } from "../fetch-bytes";
import { createOtaReader } from "./ota-source";
import { createResolver, type DiskRecipe, type DiskResolver } from "./resolver";

/** Structured-cloneable. */
export interface RecipeSource {
  kind: "recipe";
  recipe: DiskRecipe;
  /** Absolute URL. The server must answer range requests. */
  packUrl: string;
  /** The package named by the recipe. Every chunk is checked when it is read. */
  ota: Blob;
}

/** What the source picker hands over. A `blob` may end before the disk does. */
export type PickedDisk = RecipeSource | { kind: "blob"; blob: Blob };

/**
 * Opens what the picker handed over, in any thread. For the VM's disk worker:
 * `read` has the DiskRead signature of web/src/vm, `size` is where the data
 * ends, and the worker supplies zeros after it.
 */
export async function openPickedDisk(source: PickedDisk): Promise<DiskResolver> {
  if (source.kind === "recipe") return openRecipeDisk(source);
  const { blob } = source;
  return {
    size: blob.size,
    async read(offset, length) {
      try {
        return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
      } catch {
        throw new Error("The disk image can no longer be read. The file was moved, changed or deleted.");
      }
    },
  };
}

async function openRecipeDisk({ recipe, packUrl, ota }: RecipeSource): Promise<DiskResolver> {
  const reader = createOtaReader({ ...recipe.ota, sources: [] });
  await reader.useFile(ota, "Firmware package");
  return createResolver(recipe, {
    ota: reader,
    readAheadChunks: 1,
    fetchBaseRange: async (offset, length) => new Uint8Array(await fetchBytes(packUrl, { range: { offset, length } })),
  });
}
