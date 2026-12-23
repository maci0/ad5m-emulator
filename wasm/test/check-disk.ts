// Puts the changes that a browser stored on copies of the printer's
// partitions, replays their journals and checks them.
// SPDX-License-Identifier: GPL-2.0-or-later
import { closeSync, openSync, readSync, writeSync } from 'node:fs';
import { DiskChanges, type SyncFile } from '../../web/src/disk/changes';
import { CARD_BYTES } from '../../web/src/vm/ad5m';

export function run(command: string, args: string[], ok: readonly number[] = [0]): string {
  const r = Bun.spawnSync([command, ...args], { stdout: 'pipe', stderr: 'pipe', timeout: 120_000 });
  const text = r.stdout.toString() + r.stderr.toString();
  if (r.exitCode === null || !ok.includes(r.exitCode)) throw new Error(`${command} ${args.join(' ')}: ${r.exitCode}\n${text}`);
  return text;
}

export const memory = (bytes: Uint8Array): SyncFile => ({
  read(into, { at }) { const p = bytes.subarray(at, at + into.length); into.set(p); return p.length; },
  // A check does not change the files; the end of an incomplete batch is cut off in memory.
  write() { throw new Error('read only'); },
  getSize: () => bytes.length,
  truncate(size) { bytes = bytes.subarray(0, size); },
  flush() {},
});

/**
 * For a raw eMMC image; the copies go to `out`. The result throws at damage and
 * else returns the number in the file `mark` of the data partition, or -1.
 */
export function checker(disk: string, out: string): (data: Uint8Array, index: Uint8Array) => Promise<number> {
  /** Ext4 partitions of the printer by name: offset and size in bytes. */
  const partitions = (JSON.parse(run('sfdisk', ['-J', disk])) as
    { partitiontable: { partitions: { name: string; start: number; size: number }[] } }).partitiontable.partitions
    .filter((p) => p.name === 'rootfs' || p.name === 'UDISK');

  for (const { name, start, size } of partitions) {
    run('dd', [`if=${disk}`, `of=${out}/${name}.base`, 'bs=1M', `skip=${start * 512}`, `count=${size * 512}`,
      'iflag=fullblock,skip_bytes,count_bytes', 'conv=sparse', 'status=none']);
  }

  return async (data, index) => {
    const changes = new DiskChanges(memory(data), memory(index), CARD_BYTES);
    let mark = -1;
    const source = openSync(disk, 'r');
    const base = async (offset: number, length: number) => {
      const b = new Uint8Array(length);
      readSync(source, b, 0, length, offset);
      return b;
    };
    for (const { name, start, size } of partitions) {
      const part = `${out}/${name}.img`;
      run('cp', ['--reflink=auto', '--sparse=always', `${out}/${name}.base`, part]);
      const to = openSync(part, 'r+');
      for (const block of changes.blocks()) {
        // A partition need not start at a block of ours.
        const from = Math.max(block, start * 512);
        const n = Math.min(block + 2048, (start + size) * 512) - from;
        if (n > 0) writeSync(to, await changes.read(from, n, base), 0, n, from - start * 512);
      }
      closeSync(to);
      // Exit code 1 of a preening check: the journal was replayed. 4 and more: errors are left.
      const text = run('e2fsck', ['-p', part], [0, 1]);
      if (/UNEXPECTED|Fix|Clear|corrupt/i.test(text)) throw new Error(`${name}: ${text}`);
      run('e2fsck', ['-fn', part]);
      if (name === 'UDISK') mark = Number(run('debugfs', ['-R', 'cat /mark', part]).split('\n').findLast((l) => /^\d+$/.test(l)) ?? -1);
    }
    closeSync(source);
    return mark;
  };
}
