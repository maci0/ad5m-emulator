// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { placesOf } from './places.ts';

const two = (...o: Parameters<typeof placesOf>) => {
  const { dir, printers } = placesOf(...o);
  return [dir, printers];
};

test('Linux: the cache directory of the user, and a path that is not absolute is ignored', () => {
  expect(two('linux', { XDG_CACHE_HOME: '/x/cache' }, '/h')).toEqual(Array(2).fill('/x/cache/ad5m-emulator/local'));
  for (const none of [undefined, '', 'relative']) expect(two('linux', { XDG_CACHE_HOME: none }, '/h')).toEqual(Array(2).fill('/h/.cache/ad5m-emulator/local'));
});

test('Windows and macOS: printers lie apart from what can be deleted', () => {
  const own = ['C:\\L ü\\ad5m-emulator\\cache', 'C:\\L ü\\ad5m-emulator\\printers'];
  expect(two('windows', { LOCALAPPDATA: 'C:\\L ü' }, 'C:\\U')).toEqual(own);
  for (const none of [undefined, '', 'relative']) expect(two('windows', { LOCALAPPDATA: none }, 'C:\\U')[1]).toBe('C:\\U\\AppData\\Local\\ad5m-emulator\\printers');
  expect(two('macos', { XDG_CACHE_HOME: '/x' }, '/Users/u')).toEqual(['/Users/u/Library/Caches/ad5m-emulator', '/Users/u/Library/Application Support/ad5m-emulator/printers']);
});
