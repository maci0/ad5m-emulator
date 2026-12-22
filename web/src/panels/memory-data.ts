// Typed memory map, eMMC partition, register lookup and heat tracking data
// layer. Extracted from memory-map.ts so W8 owns all drawing on feat/scene.
//
// Sources:
//   - docs/PLAN.md (MMIO layout)
//   - ad5m-decomp/docs/board-notes/partition-map.md (eMMC GPT)
//   - regs.ts (register names)
//
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MmioRegion } from '../twin/backend';
import { AD5M_DRAM_PAGES } from '../twin/layout.gen';
import { lookupRegister } from './regs';

export const DRAM_BASE = 0x40000000;
export const DRAM_SIZE = 0x08000000; // 128 MiB
export const DRAM_BUCKET_SIZE = DRAM_SIZE / AD5M_DRAM_PAGES; // 32 KiB

export const CORE_LABELS: Record<number, string> = {
  0: 'T113-S3 (2x Cortex-A7)',
  1: 'N32G455 Mainboard (M4F)',
  2: 'N32G455 Eboard (M4F)',
};

export interface EmmcPartition {
  readonly id: string;
  readonly name: string;
  readonly startLba: number;
  readonly sizeLba: number;
  readonly startMib: number;
  readonly sizeMib: number;
  readonly fs: string;
  readonly mount: string;
  readonly activeBoot: boolean;
  readonly role: string;
}

/**
 * Canonical eMMC layout from ad5m-decomp/docs/board-notes/partition-map.md.
 * Active boot path loads uImage and sunxi.dtb from FAT p1 (boot-resource), not p4 (boot).
 */
export const EMMC_BOOT_PATH_NOTE =
  'Active boot path: uImage and sunxi.dtb loaded from FAT p1 (boot-resource), not p4 (boot).';

export const EMMC_PARTITIONS: readonly EmmcPartition[] = [
  {
    id: 'reserved',
    name: 'unallocated (GPT + boot0)',
    startLba: 0,
    sizeLba: 73728,
    startMib: 0.0,
    sizeMib: 36.0,
    fs: 'raw',
    mount: 'n/a',
    activeBoot: false,
    role: 'boot0 SPL, GPT, pad',
  },
  {
    id: 'p1',
    name: 'boot-resource',
    startLba: 73728,
    sizeLba: 68876,
    startMib: 36.0,
    sizeMib: 33.6,
    fs: 'vfat',
    mount: '/mnt/UDISK/p1',
    activeBoot: true,
    role: 'Active uImage and sunxi.dtb, U-Boot resources',
  },
  {
    id: 'p2',
    name: 'env',
    startLba: 142604,
    sizeLba: 2048,
    startMib: 69.6,
    sizeMib: 1.0,
    fs: 'U-Boot env',
    mount: 'n/a',
    activeBoot: false,
    role: 'Primary U-Boot environment',
  },
  {
    id: 'p3',
    name: 'env-redund',
    startLba: 144652,
    sizeLba: 2048,
    startMib: 70.6,
    sizeMib: 1.0,
    fs: 'U-Boot env',
    mount: 'n/a',
    activeBoot: false,
    role: 'Redundant U-Boot environment',
  },
  {
    id: 'p4',
    name: 'boot',
    startLba: 146700,
    sizeLba: 70400,
    startMib: 71.6,
    sizeMib: 34.4,
    fs: 'Android boot.img',
    mount: 'n/a',
    activeBoot: false,
    role: 'Captured Android boot.img (not selected by boot env)',
  },
  {
    id: 'p5',
    name: 'dsp0',
    startLba: 217100,
    sizeLba: 2048,
    startMib: 106.0,
    sizeMib: 1.0,
    fs: 'raw',
    mount: 'n/a',
    activeBoot: false,
    role: 'HiFi4 DSP firmware',
  },
  {
    id: 'p6',
    name: 'rootfs',
    startLba: 219148,
    sizeLba: 2621440,
    startMib: 107.0,
    sizeMib: 1280.0,
    fs: 'ext4',
    mount: '/',
    activeBoot: false,
    role: 'Buildroot rootfs',
  },
  {
    id: 'p7',
    name: 'UDISK',
    startLba: 2840588,
    sizeLba: 12429267,
    startMib: 1387.0,
    sizeMib: 6069.0,
    fs: 'ext4',
    mount: '/data',
    activeBoot: false,
    role: 'User data',
  },
];

export interface AddressMapEntry {
  readonly kind: 'region' | 'gap';
  readonly core: number;
  readonly base: number;
  readonly size: number;
  readonly regionIndex: number;
  readonly region: MmioRegion | null;
}

/** Return regions for a single core sorted by base address with gaps inserted. */
export function buildSortedAddressMap(
  regions: readonly MmioRegion[],
  core: number,
): AddressMapEntry[] {
  const indexed = regions
    .map((region, regionIndex) => ({ region, regionIndex }))
    .filter((x) => x.region.core === core)
    .sort((a, b) => (a.region.base >>> 0) - (b.region.base >>> 0));

  const out: AddressMapEntry[] = [];
  let cursor = indexed.length > 0 ? (indexed[0]!.region.base >>> 0) : 0;

  for (const { region, regionIndex } of indexed) {
    const base = region.base >>> 0;
    if (base > cursor) {
      out.push({
        kind: 'gap',
        core,
        base: cursor,
        size: base - cursor,
        regionIndex: -1,
        region: null,
      });
    }
    out.push({
      kind: 'region',
      core,
      base,
      size: region.size >>> 0,
      regionIndex,
      region,
    });
    const end = (base + (region.size >>> 0)) >>> 0;
    if (end > cursor) cursor = end;
  }

  return out;
}

export interface RegisterLookupResult {
  regionIndex: number;
  region: MmioRegion;
  offset: number;
  registerName: string | null;
  source: string | null;
}

/** Look up the owning region and register name for a (core, address) pair. */
export function lookupAddress(
  regions: readonly MmioRegion[],
  core: number,
  addr: number,
): RegisterLookupResult | null {
  const uAddr = addr >>> 0;
  for (let i = 0; i < regions.length; i++) {
    const r = regions[i]!;
    if (r.core !== core) continue;
    const base = r.base >>> 0;
    const end = (base + (r.size >>> 0)) >>> 0;
    if (uAddr >= base && uAddr < end) {
      const offset = (uAddr - base) >>> 0;
      const reg = lookupRegister(core, uAddr);
      return { regionIndex: i, region: r, offset, registerName: reg?.name ?? null, source: reg?.source ?? null };
    }
  }
  return null;
}

/** Convert a DRAM heat grid bucket index (0..4095) to its physical address range. */
export function dramBucketToRange(bucketIndex: number): { start: number; end: number; size: number } {
  if (bucketIndex < 0 || bucketIndex >= AD5M_DRAM_PAGES || !Number.isInteger(bucketIndex)) {
    throw new RangeError(`DRAM bucket out of range: ${bucketIndex}`);
  }
  const start = (DRAM_BASE + bucketIndex * DRAM_BUCKET_SIZE) >>> 0;
  const end = (start + DRAM_BUCKET_SIZE) >>> 0;
  return { start, end, size: DRAM_BUCKET_SIZE };
}

/** Decayed read/write heat tracker for MMIO regions. */
export class MmioHeatTracker {
  readonly readHeat: Float32Array;
  readonly writeHeat: Float32Array;
  private readonly prevReads: Uint32Array;
  private readonly prevWrites: Uint32Array;
  private readonly decay: number;
  private readonly bump: number;

  constructor(regionCount: number, decay = 0.88, bump = 0.45) {
    this.readHeat = new Float32Array(regionCount);
    this.writeHeat = new Float32Array(regionCount);
    this.prevReads = new Uint32Array(regionCount);
    this.prevWrites = new Uint32Array(regionCount);
    this.decay = decay;
    this.bump = bump;
  }

  update(counts: Uint32Array | null): void {
    if (!counts) return;
    const n = this.readHeat.length;
    for (let i = 0; i < n; i++) {
      const r = counts[i * 2] ?? 0;
      const w = counts[i * 2 + 1] ?? 0;
      if (r > (this.prevReads[i] ?? 0)) {
        this.readHeat[i] = Math.min(1, (this.readHeat[i] ?? 0) + this.bump);
      } else {
        this.readHeat[i] = (this.readHeat[i] ?? 0) * this.decay;
      }
      if (w > (this.prevWrites[i] ?? 0)) {
        this.writeHeat[i] = Math.min(1, (this.writeHeat[i] ?? 0) + this.bump);
      } else {
        this.writeHeat[i] = (this.writeHeat[i] ?? 0) * this.decay;
      }
      this.prevReads[i] = r;
      this.prevWrites[i] = w;
    }
  }
}
