import { describe, expect, test } from 'bun:test';
import { SYNTHETIC_MMIO_REGIONS } from '../twin/synthetic';
import {
  buildSortedAddressMap,
  DRAM_BASE,
  DRAM_BUCKET_SIZE,
  dramBucketToRange,
  EMMC_PARTITIONS,
  lookupAddress,
  MmioHeatTracker,
} from './memory-data';

describe('memory-data', () => {
  test('eMMC partition table matches partition-map.md', () => {
    const byId = Object.fromEntries(EMMC_PARTITIONS.map((p) => [p.id, p]));
    expect(byId.reserved!.startLba).toBe(0);
    expect(byId.reserved!.sizeMib).toBe(36.0);
    expect(byId.p1!.name).toBe('boot-resource');
    expect(byId.p1!.startLba).toBe(73728);
    expect(byId.p1!.sizeMib).toBe(33.6);
    expect(byId.p1!.activeBoot).toBe(true);
    expect(byId.p4!.activeBoot).toBe(false);
    expect(byId.p6!.name).toBe('rootfs');
    expect(byId.p6!.startLba).toBe(219148);
    expect(byId.p6!.sizeMib).toBe(1280.0);
    expect(byId.p7!.name).toBe('UDISK');
    expect(byId.p7!.startLba).toBe(2840588);
    expect(byId.p7!.sizeMib).toBe(6069.0);
  });

  test('buildSortedAddressMap sorts regions and inserts gaps', () => {
    const entries = buildSortedAddressMap(SYNTHETIC_MMIO_REGIONS, 0);
    expect(entries.length).toBeGreaterThan(10);
    let prevEnd = 0;
    let sawGap = false;
    for (const e of entries) {
      expect(e.base).toBeGreaterThanOrEqual(prevEnd);
      if (e.kind === 'gap') sawGap = true;
      prevEnd = e.base + e.size;
    }
    expect(sawGap).toBe(true);
  });

  test('lookupAddress resolves region and register', () => {
    const hit = lookupAddress(SYNTHETIC_MMIO_REGIONS, 0, 0x02000040);
    expect(hit).not.toBeNull();
    expect(hit!.region.name).toBe('PIO');
    expect(hit!.offset).toBe(0x40);
    expect(hit!.registerName).toBe('PB_DAT');

    const miss = lookupAddress(SYNTHETIC_MMIO_REGIONS, 0, 0xdeadbeef);
    expect(miss).toBeNull();
  });

  test('dramBucketToRange maps 32 KiB buckets inside 0x40000000..0x48000000', () => {
    const b0 = dramBucketToRange(0);
    expect(b0.start).toBe(DRAM_BASE);
    expect(b0.end).toBe(DRAM_BASE + DRAM_BUCKET_SIZE);
    const bLast = dramBucketToRange(4095);
    expect(bLast.end).toBe(DRAM_BASE + 128 * 1024 * 1024);
    expect(() => dramBucketToRange(-1)).toThrow();
    expect(() => dramBucketToRange(4096)).toThrow();
  });

  test('MmioHeatTracker bumps on delta and decays when idle', () => {
    const tracker = new MmioHeatTracker(2, 0.5, 0.4);
    const counts = new Uint32Array([1, 0, 0, 2]);
    tracker.update(counts);
    expect(tracker.readHeat[0]).toBeCloseTo(0.4, 3);
    expect(tracker.writeHeat[0]).toBe(0);
    expect(tracker.writeHeat[1]).toBeCloseTo(0.4, 3);

    tracker.update(counts);
    expect(tracker.readHeat[0]).toBeCloseTo(0.2, 3);
    expect(tracker.writeHeat[1]).toBeCloseTo(0.2, 3);
  });
});
