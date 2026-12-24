// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statfsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sizeSparse } from './image/assemble.ts';

// APFS and the usual file systems of Linux need no mark.
test('a disk with one written piece at its end does not take its full size', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ad5m sparse ä-'));
  const free = () => {
    const { bavail, bsize } = statfsSync(dir);
    return bavail * bsize;
  };
  const size = 2 ** 30;
  const path = join(dir, 'disk');
  try {
    const before = free();
    const file = await open(path, 'wx');
    await sizeSparse(file, path, size);
    await file.write(new Uint8Array(4096).fill(1), 0, 4096, size - 4096);
    await file.sync();
    const { size: is, blocks } = await file.stat();
    await file.close();
    expect(is).toBe(size);
    // Windows does not count the blocks. Other programs may write 256 MB meanwhile.
    if (process.platform === 'win32') expect(before - free()).toBeLessThan(size / 4);
    else expect(blocks * 512).toBeLessThan(size / 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
