// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import type { DiskRecipe } from '../disk/resolver';
import { loadOf, realWay } from './choice';
import { runAddress } from './run-address';

const recipe = (kind: 'archive' | 'local') => ({ recipe: { ota: { size: 68_679_680, sources: [{ kind }] }, base: { pack_size: 44_693_535 } } as unknown as DiskRecipe });
const SAVED = { version: '5.1.9', at: new Date(2026, 11, 23, 10, 2).getTime(), own: 90.5, bytes: 6e7, build: 'b1', recipe: null };
const DISK = { id: 'd', version: '5.2.0', recipe: null, forgeX: null, software: null, used: 5, bytes: 9e6, length: 1000 };

test('the download is the package, the pack and the emulator, less what is stored', () => {
  expect(realWay('5.2.0', loadOf(recipe('archive'), 0, 5_893_528), null, null)).toEqual({
    kind: 'new', version: '5.2.0', title: 'Run the real firmware',
    text: "FlashForge's own software runs in this browser. The first start downloads up to 119\u00a0MB, then takes about two minutes on a fast computer.",
  });
  expect(realWay('5.2.0', loadOf(recipe('archive'), 68_679_680, 5_893_528), null, null).text).toContain('up to 51\u00a0MB');
  // An emulator that is not published has no known size.
  expect(realWay('5.2.0', loadOf(recipe('archive'), 0, undefined), null, null).text).toContain('more than 113\u00a0MB');
  // The list of firmware did not come in time.
  expect(realWay('', null, null, null).text).toContain('downloads the firmware and the emulator, then');
});

test('the page of this computer names no download', () => {
  const { text } = realWay('5.2.0', loadOf(recipe('local'), 0, 5_893_528), null, null);
  expect(text).toContain('Everything comes from this computer.');
  expect(text).not.toContain('MB');
});

test('what the visitor has here comes first: the saved machine, then the printer', () => {
  const load = loadOf(recipe('archive'), 0, 5_893_528);
  const both = realWay('5.2.0', load, SAVED, DISK);
  expect(both).toMatchObject({ kind: 'saved', version: '5.1.9', title: 'Go on where you stopped, firmware 5.1.9' });
  expect(both.text).toBe('The real firmware, saved on 23\u00a0December 2026 at 10:02. It downloads up to 119\u00a0MB first.');
  const printer = realWay('5.2.0', load, null, { ...DISK, version: '5.1.9', forgeX: '1.4.2' });
  expect(printer).toMatchObject({ kind: 'printer', version: '5.1.9', title: 'Go on with your printer, firmware 5.1.9' });
  // The version that a start loads stays that of the base disk.
  expect(realWay('5.2.0', load, null, { ...DISK, version: '5.1.9', software: '5.2.0' })).toMatchObject({ version: '5.1.9', title: 'Go on with your printer, firmware 5.2.0' });
  expect(realWay('5.2.0', load, { ...SAVED, software: '5.2.0' }, null)).toMatchObject({ version: '5.1.9', title: 'Go on where you stopped, firmware 5.2.0' });
  expect(printer.text).toBe('The real firmware, with Forge-X 1.4.2 and the disk as you left it. This start downloads up to 119\u00a0MB, then takes about three minutes on a fast computer, five to six the first time with Forge-X.');
});

test('an own image has to be chosen again', () => {
  for (const way of [realWay('5.2.0', null, { ...SAVED, version: null }, null), realWay('5.2.0', null, null, { ...DISK, version: null })]) {
    expect(way.version).toBeNull();
    expect(way.title).toContain('your own image');
    expect(way.text).toContain('Choose the image of your printer again');
  }
});

test('only #run starts the firmware, and it is no link to a state', () => {
  expect(runAddress('#run')).toBeNull();
  expect(runAddress('#run=5.1.9')).toBe('5.1.9');
  for (const other of ['', '#', '#running', '#run=', '#state=run', '#state=AAAA', '#native=1:0', '#RUN', `#run=${'5'.repeat(21)}`]) expect(runAddress(other)).toBeUndefined();
});
