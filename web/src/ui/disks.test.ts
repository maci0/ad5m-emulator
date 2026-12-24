// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { writtenAfter } from '../vm/disk-store';
import { noteText, readNote } from '../vm/state-store';
import { aboutDisk, diskText, doneText, megabytes, resetText } from './disks';

const DISK = { id: 'd', version: '5.1.9', recipe: null, base: null, forgeX: '1.4.2', software: null, used: new Date(2026, 11, 23, 10, 2).getTime(), bytes: 994e6, length: 1000 };

test('the reset names firmware, date and size, and the saved machine if it goes too', () => {
  for (const text of [diskText(DISK), resetText(DISK, true, false)]) {
    expect(text).toContain('firmware 5.1.9');
    expect(text).toContain('23\u00a0December 2026 at 10:02');
    expect(text).toContain('994\u00a0MB');
  }
  expect(resetText(DISK, true, false)).toContain('saved state');
  expect(resetText(DISK, false, false)).not.toContain('saved state');
  expect(resetText({ ...DISK, version: null }, false, false)).toContain('your own image');
});

test('for the running printer the question has no second size', () => {
  const text = resetText(DISK, true, true);
  expect(text).toContain('firmware 5.1.9 has written to its disk since it was new?');
  expect(text).toContain('saved state');
  expect(text).not.toContain('MB');
});

test('an own image is never said to be in its factory state', () => {
  const own = { ...DISK, version: null };
  expect(resetText(own, false, true)).toContain('written to its disk since its first start here?');
  expect(doneText(own)).toBe('The printer with your own image is back to that image.');
  expect(doneText(DISK)).toBe('The printer with firmware 5.1.9 is as it came from the factory.');
});

test('a disk with a few files is not called a megabyte', () => {
  expect(megabytes(120e3)).toBe('less than 1\u00a0MB');
  expect(megabytes(1.4e6)).toBe('1\u00a0MB');
});

test('an installed Forge-X is named only when it was found', () => {
  expect(diskText(DISK)).toContain('Forge-X 1.4.2 was on it at its last start');
  expect(resetText(DISK, false, true)).toEndWith('since it was new? Forge-X 1.4.2 goes with it. This cannot be undone.');
  for (const text of [diskText, (d: typeof DISK) => resetText(d, false, false)]) expect(text({ ...DISK, forgeX: null } as unknown as typeof DISK)).not.toContain('Forge-X');
});

test('a printer with an update has the name of what is installed, and is the delivered one again after a reset', () => {
  const updated = { ...DISK, software: '5.2.0' };
  expect(diskText(updated)).toStartWith('The printer with firmware 5.2.0 (delivered with 5.1.9) has changes on its disk');
  expect(resetText(updated, false, true)).toStartWith('Delete everything that the printer with firmware 5.2.0 (delivered with 5.1.9) has written');
  expect(doneText(updated)).toBe('The printer with firmware 5.1.9 is as it came from the factory.');
  expect(diskText({ ...DISK, software: '5.1.9' })).toStartWith('The printer with firmware 5.1.9 has changes on its disk');
  expect(diskText({ ...updated, version: null })).toStartWith('The printer with your own image has changes');
});

test('a disk that was written to after a save is told from one that was not', () => {
  // Freeing the older moments adds a mark.
  expect(writtenAfter(DISK, { at: 1000, sum: 0 })).toBe(false);
  expect(writtenAfter(DISK, { at: 984, sum: 0 })).toBe(false);
  expect(writtenAfter(DISK, { at: 976, sum: 0 })).toBe(true);
});

test('the note of a saved machine is taken only when it is whole', () => {
  const inputs = [{ at: 5_000_000n, op: 1, words: [1, 2, 3, 0, 0] }];
  const note = { startTime: 5, disk: { id: 'd', moment: { at: 40, sum: 7 } }, history: inputs };
  expect(readNote(noteText(note))).toEqual(note);
  for (const history of ['disk', 'stick', 'restart', 'camera'] as const) {
    expect(readNote(noteText({ startTime: 5, disk: null, history }))).toEqual({ startTime: 5, disk: null, history });
  }
  for (const finger of [null, { x: 40, y: 176 }]) expect(readNote(noteText({ startTime: 5, disk: null, history: 'disk', finger }))?.finger).toEqual(finger);
  for (const finger of [7, 'x', {}, { x: -1, y: 0 }, { x: 0.5, y: 0 }]) expect(readNote(JSON.stringify({ startTime: 5, disk: null, history: 'disk', finger }))).toEqual({ startTime: 5, disk: null, history: 'disk' });
  expect(readNote('{"startTime":5,"disk":null,"history":"other"}')).toBeNull();
  for (const text of ['', '{', 'null', '7', '{}', '{"startTime":5}', '{"startTime":"5","disk":null}', '{"startTime":5,"disk":{"id":"d"}}', '{"startTime":5,"disk":{"id":"d","moment":{"at":"1","sum":1}}}']) {
    expect(readNote(text)).toBeNull();
  }
});

test('a printer of a link is not blamed on the window', () => {
  const link = aboutDisk({ shared: true, stores: false, bytes: 0 }, true);
  expect(link).toStartWith('This printer came from a link.');
  expect(link).toContain('unless you save the printer');
  expect(aboutDisk({ shared: false, stores: false, bytes: 0 }, true)).toStartWith('This window does not let the page store anything.');
  expect(aboutDisk({ shared: false, stores: true, bytes: 5e6 }, false)).toContain('5\u00a0MB so far');
});
