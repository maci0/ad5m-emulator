// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileSystems } from './file-systems.ts';

test('errors that ext4 has noted are found, other partitions are left out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ad5m-fs-'));
  try {
    const path = join(dir, 'disk');
    const disk = Buffer.alloc(64 * 1024);
    disk.write('EFI PART', 512, 'latin1');
    disk.writeBigUInt64LE(2n, 512 + 72);
    disk.writeUInt32LE(4, 512 + 80);
    disk.writeUInt32LE(128, 512 + 84);
    // The first has no ext4, the third is empty.
    for (const [i, sector] of [[0, 10], [1, 20], [3, 40]] as const) disk.writeBigUInt64LE(BigInt(sector), 1024 + i * 128 + 32);
    const ext4 = (sector: number, state: number, errors: number, checked: number) => {
      const at = sector * 512 + 1024;
      disk.writeUInt16LE(0xef53, at + 0x38);
      disk.writeUInt16LE(state, at + 0x3a);
      disk.writeUInt32LE(checked, at + 0x40);
      disk.writeUInt32LE(errors, at + 0x194);
    };
    ext4(20, 1, 0, 7);
    ext4(40, 3, 5, 8);
    writeFileSync(path, disk);
    expect(fileSystems(path)).toEqual([{ partition: 2, errors: 0, marked: false, checked: 7 }, { partition: 4, errors: 5, marked: true, checked: 8 }]);
    writeFileSync(path, disk.subarray(0, 21_000));
    expect(() => fileSystems(path)).toThrow('is cut off');
    writeFileSync(path, Buffer.alloc(4096));
    expect(() => fileSystems(path)).toThrow('has no GPT');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
