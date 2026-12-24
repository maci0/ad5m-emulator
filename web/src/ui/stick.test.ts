// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import type { StickEntry } from '../disk/stick-store';
import type { StickFile } from '../disk/usb-stick';
import { describe as about, refusal, unpacked } from './stick';
import { bytesText } from './stick-files';

const entry = (path: string, day = 1): StickEntry => ({ path, folder: false, size: 512, modified: new Date(2026, 1, day).getTime() });
const file = (name: string): StickFile => ({ name, data: new Blob(['x']) });
const RULES = { forgeX: false, startedOnce: null, forgeXReads: true, forgeXRuns: false, forgeXStarts: false };
const on = (...entries: StickEntry[]) => about({ entries, image: null }, RULES);

describe('the stick of a visitor', () => {
  test('the newest package counts', () => {
    expect(on(entry('Adventurer5MPro-1.tgz', 3), entry('Adventurer5MPro-2.tgz', 9)).text).toContain('installs Adventurer5MPro-2.tgz');
  });
  test('many files are counted, folders are not', () => {
    const files = [1, 2, 3, 4, 5].map((n) => entry(`${n}.gx`));
    expect(on(...files, { path: 'x', folder: true, size: 0, modified: 0 }).text).toBe('On the stick: 1.gx, 2.gx, 3.gx and 2 more. Start the print on the display.');
    expect(on().text).toBe('The stick is empty.');
  });
  test('an update in one folder goes to the top, other folders stay', () => {
    const names = (...n: string[]) => unpacked(n.map(file)).map((f) => f.name);
    expect(names('live/flashforge_init.sh', 'live/bin/run')).toEqual(['flashforge_init.sh', 'bin/run']);
    expect(names('prints/a.gx', 'prints/b.gx')).toEqual(['prints/a.gx', 'prints/b.gx']);
    expect(names('a/flashforge_init.sh', 'b/1')).toEqual(['a/flashforge_init.sh', 'b/1']);
    expect(names('flashforge_init.sh')).toEqual(['flashforge_init.sh']);
  });
  test('an update needs an emulator that can restart the printer', () => {
    expect(on(entry('Adventurer5MPro-1.tgz')).update).toBe(true);
    expect(on(entry('flashforge_init.sh')).update).toBe(false);
    expect(refusal({ canRestart: false }, true)).toContain('cannot finish an update');
    expect(refusal({ canRestart: true }, true)).toBeNull();
    expect(refusal({ canRestart: false }, false)).toBeNull();
  });
  test('sizes', () => {
    expect([0, 999, 1000, 9949, 12_345, 999_999, 76e6, 8.0e9].map((n) => bytesText(n).replace('\u00a0', ' '))).toEqual(['0 bytes', '999 bytes', '1.0 kB', '9.9 kB', '12 kB', '1.0 MB', '76 MB', '8.0 GB']);
  });
});
