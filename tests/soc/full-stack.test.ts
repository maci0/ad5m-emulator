// What full-stack.ts says about a run that did not reach its end or did not go
// well, and the tools it takes.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, expect, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { discard, temporary } from '../lib/temporary.ts';
import { fullStack, options, saveLog, unfinished, verdict } from './full-stack.ts';

const dir = temporary('full');
afterAll(() => discard(dir));

test('a run that reached its end has no fault', () => expect(unfinished(900.2, 900, null)).toEqual([]));
test('a run cut off by the wall limit is a fault', () => expect(unfinished(660, 900, null)).toEqual(['cut off by --limit at 660.0 of 900.0 s']));
test('a machine that ended by itself is a fault', () => expect(unfinished(901, 900, 1)).toEqual(['QEMU ended by itself at 901.0 s, exit 1']));

const LOG = "Configured MCU 'mcu' (1)\nConfigured MCU 'eboard' (2)\nStats 9.9: mcu: freq=143000000 eboard: freq=9\nStats 10.9: mcu: freq=144000010 eboard: freq=143999000\n";
const answers = (state: string, bed: number): string =>
  `KLIPPY {"state": "${state}"}\nKLIPPY {"status": {"extruder": {"temperature": 25.02}, "heater_bed": {"temperature": ${bed}}}}\n`;

test('the log and the answers of a good run have no fault', () => expect(verdict(LOG, answers('ready', 25), true)).toEqual([]));
test.each([
  [LOG.replace("'eboard'", "'other'"), answers('ready', 25), "no 'Configured MCU 'eboard'' in klippy's log"],
  [`${LOG}MCU 'mcu' shutdown: Timer too close\n`, answers('ready', 25), "MCU 'mcu' shutdown: Timer too close"],
  [LOG.replace('144000010', '144200000'), answers('ready', 25), 'an MCU clock is more than 0.1 % off 144 MHz'],
  [LOG, answers('startup', 25), 'klippy was not ready at each question'],
  [LOG, '', 'klippy was not ready at each question'],
  [LOG, answers('ready', 40), 'a temperature is outside 15 to 40 C'],
])('a fault in the log or in an answer, %#', (log, text, fault) => expect(verdict(log, text, true)).toEqual([fault]));

test('qemu-img is the one beside QEMU', async () => {
  const [img, path] = [join(dir, 'qemu-img'), process.env.PATH];
  writeFileSync(img, '#!/bin/sh\nexit 7\n');
  chmodSync(img, 0o755);
  process.env.PATH = '';
  try {
    expect(() => saveLog(img, join(dir, 'disk.qcow2'), dir)).toThrow('qemu-img ended with 7');
    const o = options(['--qemu', join(dir, 'qemu-system-arm'), '--kernel', 'k', '--dtb', 'd', '--disk', 'disk', '--mcus', 'm', '--iap', 'i', '--out', join(dir, 'out')]);
    await expect(fullStack(o)).rejects.toThrow('qemu-img ended with 7');
  } finally {
    process.env.PATH = path;
  }
});

test('times and places on the command line', () => {
  const o = options(['--kernel', 'k', '--dtb', 'd', '--disk', 'x', '--mcus', 'm', '--iap', 'i', '--shot', '70', '--shot', '80.5', '--tap', '60:735,80', '61:echo a:b', '--qemu-arg=-d']);
  expect(o).toMatchObject({ shots: [70, 80.5], taps: [{ at: 60, x: 735, y: 80 }], commands: [{ at: 61, line: 'echo a:b' }], qemuArgs: ['-d'] });
  expect(() => options(['--kernel', 'k'])).toThrow('needed');
});
