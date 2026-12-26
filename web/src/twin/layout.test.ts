import { describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AD5M_DEP_RECORD_SIZE,
  AD5M_DEP_RING_LEN,
  AD5M_DRAM_PAGES,
  AD5M_FB_HEIGHT,
  AD5M_FB_WIDTH,
  AD5M_MMIO_COUNT_SIZE,
  AD5M_MMIO_DESC_SIZE,
  AD5M_MMIO_RECORD_SIZE,
  AD5M_MMIO_REGIONS,
  AD5M_MMIO_RING_LEN,
  AD5M_TWIN_ABI,
  AD5M_TWIN_MAGIC,
  AD5M_UART_RECORD_SIZE,
  AD5M_UART_RING_LEN,
  Ad5mCmdRecordLayout,
  Ad5mDepRecordLayout,
  Ad5mMmioCountLayout,
  Ad5mMmioDescLayout,
  Ad5mMmioRecordLayout,
  Ad5mTwinHeaderLayout,
  Ad5mTwinStateLayout,
  Ad5mUartRecordLayout,
} from './layout.gen';
import { TwinReader } from './reader';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

describe('twin layout generated offsets', () => {
  test('match C compiler offsetof and sizeof', () => {
    const structs: Record<string, { size: number; layout: Record<string, number> }> = {
      Ad5mTwinHeader: { size: Ad5mTwinHeaderLayout ? 48 : 0, layout: Ad5mTwinHeaderLayout },
      Ad5mTwinState: { size: 0, layout: Ad5mTwinStateLayout },
      Ad5mMmioCount: { size: AD5M_MMIO_COUNT_SIZE, layout: Ad5mMmioCountLayout },
      Ad5mMmioDesc: { size: AD5M_MMIO_DESC_SIZE, layout: Ad5mMmioDescLayout },
      Ad5mDepRecord: { size: AD5M_DEP_RECORD_SIZE, layout: Ad5mDepRecordLayout },
      Ad5mUartRecord: { size: AD5M_UART_RECORD_SIZE, layout: Ad5mUartRecordLayout },
      Ad5mMmioRecord: { size: AD5M_MMIO_RECORD_SIZE, layout: Ad5mMmioRecordLayout },
      Ad5mCmdRecord: { size: 0, layout: Ad5mCmdRecordLayout },
    };

    const lines = [
      '#include <stddef.h>',
      '#include <stdio.h>',
      '#include "hw/ad5m/twin_state.h"',
      'int main(void) {',
    ];

    for (const [sname, info] of Object.entries(structs)) {
      lines.push(`  printf("SIZE %s %zu\\n", "${sname}", sizeof(${sname}));`);
      for (const fname of Object.keys(info.layout)) {
        lines.push(`  printf("OFF %s.%s %zu\\n", "${sname}", "${fname}", offsetof(${sname}, ${fname}));`);
      }
    }
    lines.push('  return 0;', '}');

    const tmp = mkdtempSync(join(tmpdir(), 'ad5m-layout-'));
    try {
      const cPath = join(tmp, 'check.c');
      const binPath = join(tmp, 'check');
      writeFileSync(cPath, lines.join('\n'), 'utf8');
      execFileSync('cc', ['-I', join(REPO_ROOT, 'qemu/overlay/include'), cPath, '-o', binPath]);
      const out = execFileSync(binPath, { encoding: 'utf8' });

      const headerTs = readFileSync(join(REPO_ROOT, 'web/src/twin/layout.gen.ts'), 'utf8');
      for (const rawLine of out.trim().split('\n')) {
        const parts = rawLine.split(' ');
        if (parts[0] === 'SIZE') {
          const sname = parts[1]!;
          const cSize = Number(parts[2]);
          const upper = sname.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
          const m = new RegExp(`export const ${upper}_SIZE = (\\d+);`).exec(headerTs);
          expect(m).not.toBeNull();
          expect(Number(m![1])).toBe(cSize);
        } else if (parts[0] === 'OFF') {
          const [sname, fname] = parts[1]!.split('.') as [string, string];
          const cOff = Number(parts[2]);
          expect(structs[sname]!.layout[fname]).toBe(cOff);
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function makeTestRegion(): ArrayBuffer {
  const offState = 64;
  const offMmioCount = 512;
  const offMmioDesc = offMmioCount + AD5M_MMIO_REGIONS * AD5M_MMIO_COUNT_SIZE;
  const offDramHeat = offMmioDesc + AD5M_MMIO_REGIONS * AD5M_MMIO_DESC_SIZE;
  const offDepRing = offDramHeat + AD5M_DRAM_PAGES;
  const offUartRing = offDepRing + AD5M_DEP_RING_LEN * AD5M_DEP_RECORD_SIZE;
  const offMmioRing = offUartRing + AD5M_UART_RING_LEN * AD5M_UART_RECORD_SIZE;
  const offCmdRing = offMmioRing + AD5M_MMIO_RING_LEN * AD5M_MMIO_RECORD_SIZE;
  const offFb = offCmdRing + 256 * 32;
  const total = offFb + AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4;

  const buf = new ArrayBuffer(total);
  const v = new DataView(buf);
  v.setUint32(Ad5mTwinHeaderLayout.magic, AD5M_TWIN_MAGIC, true);
  v.setUint32(Ad5mTwinHeaderLayout.abi, AD5M_TWIN_ABI, true);
  v.setUint32(Ad5mTwinHeaderLayout.region_size, total, true);
  v.setUint32(Ad5mTwinHeaderLayout.off_state, offState, true);
  v.setUint32(Ad5mTwinHeaderLayout.off_mmio_count, offMmioCount, true);
  v.setUint32(Ad5mTwinHeaderLayout.off_mmio_desc, offMmioDesc, true);
  v.setUint32(Ad5mTwinHeaderLayout.off_dram_heat, offDramHeat, true);
  v.setUint32(Ad5mTwinHeaderLayout.off_dep_ring, offDepRing, true);
  v.setUint32(Ad5mTwinHeaderLayout.off_uart_ring, offUartRing, true);
  v.setUint32(Ad5mTwinHeaderLayout.off_mmio_ring, offMmioRing, true);
  v.setUint32(Ad5mTwinHeaderLayout.off_cmd_ring, offCmdRing, true);
  v.setUint32(Ad5mTwinHeaderLayout.off_fb, offFb, true);
  return buf;
}

describe('TwinReader', () => {
  test('reads region names from shared memory', () => {
    const plain = new Uint8Array(makeTestRegion());
    const shared = new SharedArrayBuffer(plain.length);
    new Uint8Array(shared).set(plain);
    const v = new DataView(shared);
    const desc = v.getUint32(Ad5mTwinHeaderLayout.off_mmio_desc, true);
    new Uint8Array(shared).set(new TextEncoder().encode('uart0'), desc + Ad5mMmioDescLayout.name);
    // Some browsers refuse shared memory here, Bun does not.
    const decode = spyOn(TextDecoder.prototype, 'decode');
    try {
      expect(new TwinReader(shared).mmioRegions()[0]?.name).toBe('uart0');
      expect(decode).toHaveBeenCalled();
      for (const [input] of decode.mock.calls) {
        expect((input as Uint8Array).buffer).not.toBeInstanceOf(SharedArrayBuffer);
      }
    } finally {
      decode.mockRestore();
    }
  });

  test('reads snapshot, respects odd seqlock, drains rings with overflow, converts fb', () => {
    const buf = makeTestRegion();
    const v = new DataView(buf);
    const bytes = new Uint8Array(buf);
    const reader = new TwinReader(buf);
    const s = reader.header.offState;

    // Odd seq returns null
    v.setUint32(s + Ad5mTwinStateLayout.seq, 3, true);
    expect(reader.readSnapshot(2)).toBeNull();

    // Even seq returns snapshot
    v.setUint32(s + Ad5mTwinStateLayout.seq, 4, true);
    v.setUint32(s + Ad5mTwinStateLayout.boot_stage, 7, true);
    v.setBigUint64(s + Ad5mTwinStateLayout.vtime_ns, 1_500_000_000n, true);
    v.setFloat64(s + Ad5mTwinStateLayout.pos_x, 12.5, true);
    v.setFloat32(s + Ad5mTwinStateLayout.temp_hotend, 210.25, true);
    const snap = reader.readSnapshot();
    expect(snap).not.toBeNull();
    expect(snap!.bootStage).toBe(7);
    expect(snap!.vtimeNs).toBe(1_500_000_000n);
    expect(snap!.pos[0]).toBe(12.5);
    expect(snap!.temp.hotend).toBeCloseTo(210.25, 2);

    // MMIO region descriptor
    const desc = reader.header.offMmioDesc;
    const name = 'PIO';
    for (let i = 0; i < name.length; i++) bytes[desc + i] = name.charCodeAt(i);
    v.setUint32(desc + Ad5mMmioDescLayout.base, 0x02000000, true);
    v.setUint32(desc + Ad5mMmioDescLayout.size, 0x1000, true);
    v.setUint32(desc + Ad5mMmioDescLayout.core, 0, true);
    v.setUint32(desc + Ad5mMmioDescLayout.flags, 0, true);
    const regions = reader.mmioRegions();
    expect(regions.length).toBe(1);
    expect(regions[0]!.name).toBe('PIO');
    expect(regions[0]!.base).toBe(0x02000000);

    // UART overflow detection
    v.setUint32(s + Ad5mTwinStateLayout.uart_head, AD5M_UART_RING_LEN + 5, true);
    const uart = reader.drainUart();
    expect(uart.dropped).toBe(5);
    expect(uart.items.length).toBe(AD5M_UART_RING_LEN);

    // Framebuffer xRGB -> RGBA (aligned fast path and unaligned fallback)
    v.setUint32(reader.header.offFb, 0xaa112233, true); // B=0x33, G=0x22, R=0x11
    v.setUint32(reader.header.offFb + 4, 0x55aabbcc, true);
    v.setUint32(s + Ad5mTwinStateLayout.fb_seq, 1, true);
    const fb = reader.framebuffer();
    expect([fb[0], fb[1], fb[2], fb[3]]).toEqual([0x11, 0x22, 0x33, 255]);
    expect([fb[4], fb[5], fb[6], fb[7]]).toEqual([0xaa, 0xbb, 0xcc, 255]);
    expect(reader.drainDeposition().items.count).toBe(0);
    expect(reader.drainUart().items.length).toBe(0);
    expect(reader.drainMmio().items.length).toBe(0);

    const padded = new ArrayBuffer(buf.byteLength + 1);
    new Uint8Array(padded, 1).set(new Uint8Array(buf));
    const unaligned = new TwinReader(padded, 1);
    const ufb = unaligned.framebuffer();
    expect([ufb[0], ufb[1], ufb[2], ufb[3]]).toEqual([0x11, 0x22, 0x33, 255]);
    expect([ufb[4], ufb[5], ufb[6], ufb[7]]).toEqual([0xaa, 0xbb, 0xcc, 255]);
  });
});
