// Where the data of the emulated eMMC comes from.
// SPDX-License-Identifier: GPL-2.0-or-later

import { openPickedDisk, type PickedDisk } from '../disk/recipe-disk';
import { type Seed, withSeed } from '../disk/seed';
import type { Patience } from '../fetch-bytes';
import type { DiskRead } from './disk-ring';

/** The guest sees zeros after the end of the source. */
export type DiskSource = (
  | PickedDisk
  /** A server that answers range requests. */
  | { kind: 'url'; url: string; size: number }
) & {
  /** Lies on the disk before the guest writes to it. */
  seed?: Seed;
};

/** For any thread. Without `net` a download that fails is an error of the read. */
export async function openDisk(source: DiskSource, net?: Patience, onLoaded?: (bytes: number) => void): Promise<{ size: number; read: DiskRead }> {
  const { size, read } = await openPlain(source, net, onLoaded);
  return { size, read: source.seed === undefined ? read : withSeed(read, source.seed) };
}

async function openPlain(source: DiskSource, net?: Patience, onLoaded?: (bytes: number) => void): Promise<{ size: number; read: DiskRead }> {
  if (source.kind !== 'url') return openPickedDisk(source, net, onLoaded);
  return {
    size: source.size,
    read: async (offset, length) => {
      // The browser cache handles ranges of one URL one at a time.
      const res = await fetch(source.url, {
        cache: 'no-store',
        headers: { Range: `bytes=${offset}-${offset + length - 1}` },
      });
      if (res.status !== 206) throw new Error(`HTTP ${res.status} for a range of the disk`);
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}
