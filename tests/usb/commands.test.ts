// Commands that Forge-X and the stock scripts run on the base system: stock
// kernel, a root shell, no stock UI. commands.sh comes in on the stick and runs
// every form there. Before that, lsblk has to name the type of sticks with other
// file systems. Needs the tools of stick.test.ts, e2fsprogs, exfatprogs and
// util-linux. Skipped as stick.test.ts is.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discard, temporary } from '../lib/temporary.ts';
import { makeStick, partitioned, tool } from './files.ts';
import { available, Machine, MOUNT } from './machine.ts';

const LIMIT = 600_000;
/** What lsblk has to say, the partition type and what fills the partition. Forge-X mounts ext and FAT; the others must not pass for one of them. */
const KINDS: [kind: string, type: string, command: string[]][] = [
  ['ext2', '83', ['mkfs.ext2', '-q']],
  ['ext3', '83', ['mkfs.ext3', '-q']],
  ['ext4', '83', ['mkfs.ext4', '-q']],
  ['exfat', '7', ['mkfs.exfat']],
  ['swap', '82', ['mkswap', '-q']],
  ['', '83', ['true']],
];
const MIB = 2 ** 20;

/** One partition of 16 MiB with that content. */
function makeDisk(path: string, type: string, command: string[]): void {
  const part = `${path}.part`;
  writeFileSync(part, '');
  truncateSync(part, 16 * MIB);
  tool([...command, part]);
  partitioned(path, 17, type);
  tool(['dd', `if=${part}`, `of=${path}`, 'bs=1M', 'seek=1', 'conv=notrunc', 'status=none']);
  rmSync(part);
}

describe.skipIf(!available)('the commands of the base system', () => {
  let dir: string;
  let m: Machine;
  beforeAll(async () => {
    dir = temporary('commands');
    m = await Machine.open(dir);
    await m.sh('ln -s /proc/self/fd /dev/fd; /sbin/udevd -d');
  }, LIMIT);
  // Also after a failure: the next case must not see this stick.
  afterEach(async () => {
    await m.unplug();
    await m.wait('[ ! -e /dev/sda ]');
  }, LIMIT);
  afterAll(async () => {
    await m?.close();
    discard(dir);
  }, LIMIT);

  test.each(KINDS)('lsblk names a stick with "%s"', async (kind, type, command) => {
    const disk = join(dir, `kind-${kind}.img`);
    makeDisk(disk, type, command);
    await m.plug(disk);
    await m.wait('[ -b /dev/sda1 ]');
    expect(await m.sh('lsblk -dnro FSTYPE /dev/sda1')).toBe(kind);
  }, LIMIT);

  test('every form of commands.sh', async () => {
    const stick = join(dir, 'stick.img');
    makeStick(stick, 64, { 'commands.sh': readFileSync(join(import.meta.dir, 'commands.sh')) });
    await m.plug(stick);
    await m.wait('[ -b /dev/sda1 ]');
    await m.sh(`${MOUNT} && cp /media/commands.sh /tmp/ && umount /media`);
    const { text } = await m.run('bash /tmp/commands.sh /dev/sda1 vfat', 400);
    console.log(text);
    expect(text).toEndWith(' 0 failed');
  }, LIMIT);
});
