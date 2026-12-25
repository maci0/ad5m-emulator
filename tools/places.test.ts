// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { placesOf } from './places.ts';

const two = (...o: Parameters<typeof placesOf>) => {
  const { dir, printers } = placesOf(...o);
  return [dir, printers];
};

test('Linux: printers lie in the data directory, and a path that is not absolute is ignored', () => {
  const cache = '/h/.cache/ad5m-emulator/local';
  for (const none of [undefined, '', 'relative']) {
    expect(placesOf('linux', { XDG_CACHE_HOME: none, XDG_DATA_HOME: none }, '/h')).toMatchObject({ dir: cache, before: cache, printers: '/h/.local/share/ad5m-emulator/printers' });
  }
  expect(placesOf('linux', { XDG_CACHE_HOME: '/x', XDG_DATA_HOME: '/y' }, '/h')).toMatchObject({ dir: '/x/ad5m-emulator/local', before: '/x/ad5m-emulator/local', printers: '/y/ad5m-emulator/printers' });
});

test('Linux: with a cache directory of the user and no data directory everything stays there', () => {
  const places = placesOf('linux', { XDG_CACHE_HOME: '/x/cache' }, '/h');
  expect([places.dir, places.printers, places.before]).toEqual([...Array(2).fill('/x/cache/ad5m-emulator/local'), undefined]);
  expect(places.stay).toContain('XDG_DATA_HOME is not');
});

test('Windows and macOS: printers lie apart from what can be deleted', () => {
  const own = ['C:\\L ü\\ad5m-emulator\\cache', 'C:\\L ü\\ad5m-emulator\\printers'];
  expect(two('windows', { LOCALAPPDATA: 'C:\\L ü' }, 'C:\\U')).toEqual(own);
  for (const none of [undefined, '', 'relative']) expect(two('windows', { LOCALAPPDATA: none }, 'C:\\U')[1]).toBe('C:\\U\\AppData\\Local\\ad5m-emulator\\printers');
  expect(two('macos', { XDG_CACHE_HOME: '/x' }, '/Users/u')).toEqual(['/Users/u/Library/Caches/ad5m-emulator', '/Users/u/Library/Application Support/ad5m-emulator/printers']);
});
