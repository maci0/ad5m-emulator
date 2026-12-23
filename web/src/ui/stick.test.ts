// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import { StickError, type StickFile } from '../disk/usb-stick';
import { makeStick, refusal } from './stick';

const file = (name: string, day = 1, size = 512): StickFile => ({ name, data: new Blob([new Uint8Array(size)]), modified: new Date(2026, 1, day) });

const OPEN_BASE = { forgeX: false, startedOnce: null };

describe('the stick of a visitor', () => {
  test('a folder stands for the stick itself', () => {
    const { text } = makeStick([file('live/flashforge_init.sh'), file('live/bin/run')], OPEN_BASE);
    expect(text).toBe('On the stick: flashforge_init.sh, bin/run. The printer runs flashforge_init.sh when it starts.');
  });
  test('two folders keep their names', () => {
    expect(makeStick([file('a/1'), file('b/1')], OPEN_BASE).text).toStartWith('On the stick: a/1, b/1. ');
  });
  test('the newest package counts', () => {
    const { text } = makeStick([file('Adventurer5MPro-1.tgz', 3), file('Adventurer5MPro-2.tgz', 9)], OPEN_BASE);
    expect(text).toContain('installs Adventurer5MPro-2.tgz');
  });
  test('many files are counted', () => {
    expect(makeStick([1, 2, 3, 4, 5].map((n) => file(`${n}.gx`)), OPEN_BASE).text).toBe('On the stick: 1.gx, 2.gx, 3.gx and 2 more. Start the print on the display.');
  });
  test('one image is used as it is', () => {
    const image = file('my.img', 1, 1024);
    expect(makeStick([image], OPEN_BASE).blob).toBe(image.data);
    expect(() => makeStick([file('my.img', 1, 100)], OPEN_BASE)).toThrow(StickError);
    // Beside other files it is a file.
    expect(makeStick([image, file('a.txt')], OPEN_BASE).text).toContain('my.img, a.txt');
  });
  test('an update needs an emulator that can restart the printer', () => {
    expect(makeStick([file('Adventurer5MPro-1.tgz')], OPEN_BASE).update).toBe(true);
    expect(makeStick([file('flashforge_init.sh')], OPEN_BASE).update).toBe(false);
    expect(refusal({ canRestart: false }, true)).toContain('cannot finish an update');
    expect(refusal({ canRestart: true }, true)).toBeNull();
    expect(refusal({ canRestart: false }, false)).toBeNull();
  });
});
