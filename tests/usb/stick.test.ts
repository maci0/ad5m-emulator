// The USB stick with the stock kernel and a root shell, see machine.ts. The
// cases build on each other. Needs mtools, dosfstools, sfdisk and setpriv.
// Skipped without the emulator (AD5M_QEMU) or the image (AD5M_DISK).
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Ad5mInput } from '../../web/src/twin/layout.gen.ts';
import { QmpError } from '../lib/qmp.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { makeStick, readStick } from './files.ts';
import { available, Machine, MOUNT } from './machine.ts';

const LIMIT = 240_000;
const BIT = Ad5mInput.AD5M_IN_USB_STICK;

let dir: string;
let [stick, second] = ['', ''];
const data = randomBytes(24 << 20);
beforeAll(() => {
  dir = temporary('usb');
  [stick, second] = [join(dir, 'stick.img'), join(dir, 'second.img')];
  if (!available) return;
  makeStick(stick, 64, { 'print.gx': data });
  makeStick(second, 64, { 'second.gx': Buffer.from('second') });
});
afterAll(() => discard(dir));

/** No frame timer runs, with an empty port and with an idle stick. */
async function idle(m: Machine): Promise<void> {
  // The root hub suspends after about 2 s.
  await m.sh('sync; sleep 4');
  const before = m.steps();
  await m.sh('sleep 3');
  expect(m.steps() - before, 'controller steps in 3 s').toBeLessThanOrEqual(2);
}

const readSecond = async (m: Machine): Promise<void> => {
  await m.wait('[ -b /dev/sda1 ]');
  expect((await m.run(`${MOUNT} && cat /media/second.gx; umount /media`)).text).toBe('second');
};

describe.skipIf(!available)('a stick that comes and goes', () => {
  let m: Machine;
  beforeAll(async () => {
    m = await Machine.open(dir);
  }, LIMIT);
  afterAll(() => m?.close(), LIMIT);

  test('the partition appears, mounts as firmwareExe mounts it, and a file reads back', async () => {
    await idle(m);
    await m.plug(stick);
    await m.wait('[ -b /dev/sda1 ]');
    expect(await m.sh('cat /sys/bus/usb/devices/3-1/speed')).toBe('480');
    await m.sh(MOUNT);
    const before = m.steps();
    expect(await m.sh('md5sum /media/print.gx', 60)).toStartWith(createHash('md5').update(data).digest('hex'));
    expect(m.steps() - before, 'the trace shows the transfers').toBeGreaterThan(100);
  }, LIMIT);

  test('a file written by the guest is in the image after the stick is out', async () => {
    await m.sh('cp /etc/fstab /media/fstab && umount /media');
    await idle(m);
    await m.unplug();
    await m.wait('[ ! -e /dev/sda ]');
    const words = (text: string): string[] => text.trim().split(/\s+/);
    expect(words(readStick(stick, 'fstab').toString())).toEqual(words(await m.sh('cat /etc/fstab')));
  }, LIMIT);

  test('removal in the middle of a copy: cp fails, the node goes, the kernel survives', async () => {
    await m.plug(stick);
    await m.wait('[ -b /dev/sda1 ]');
    await m.sh(`${MOUNT} && echo 3 > /proc/sys/vm/drop_caches`);
    m.con.begin('cp /media/print.gx /tmp/copy & until [ -n "$(find /tmp/copy -size +4000 2>/dev/null)" ]; do usleep 10000; done; echo flowing; wait $!');
    await m.con.expect(/flowing\r?\n/, 30);
    await m.unplug();
    const { text } = await m.con.finish(60);
    expect(Number(await m.sh('wc -c < /tmp/copy')), 'cp finished before the stick was out').toBeLessThan(data.length);
    expect(text).toContain('Input/output error');
    await m.wait('[ ! -e /dev/sda1 ]');
    await m.sh('umount /media');
  }, LIMIT);

  test('the next stick, through AD5M_CMD_INPUT, with the state bit', async () => {
    await m.set('image', second);
    await m.twin.command('INPUT', [BIT, 1]);
    await m.shown(true);
    await readSecond(m);
    await m.twin.command('INPUT', [BIT, 0]);
    await m.shown(false);
    await m.wait('[ ! -e /dev/sda ]');
  }, LIMIT);

  test('a missing image leaves the stick out and the bit clear', async () => {
    await m.set('image', join(dir, 'none'));
    await m.twin.command('INPUT', [BIT, 1]);
    await expect(m.set('plugged', true)).rejects.toThrow(QmpError);
    await m.shown(false);
  }, LIMIT);
});

test.skipIf(!available)('a stick that is in the port at power-on is found', async () => {
  const m = await Machine.open(
    dir,
    // The form the browser uses for its own block driver.
    '-global', `ad5m-usb-stick.image=json:${JSON.stringify({ driver: 'file', filename: second })}`,
    '-global', 'ad5m-usb-stick.plugged=on',
  );
  try {
    await m.shown(true);
    await readSecond(m);
  } finally {
    await m.close();
  }
}, LIMIT);
