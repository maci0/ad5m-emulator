// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { readSaved, type Saved } from './saved';

const store = (text: string | null) => ({ getItem: () => text, setItem: () => {}, removeItem: () => {} });
const SAVED: Saved = { version: '5.2.0', at: 1_000, own: 90.5, bytes: 6e7, build: 'b1' };

test('a remembered machine is read back', () => {
  expect(readSaved(store(JSON.stringify(SAVED)))).toEqual(SAVED);
  expect(readSaved(store(JSON.stringify({ ...SAVED, version: null })))?.version).toBeNull();
});

test('nothing is offered for a missing or damaged note', () => {
  for (const text of [null, '', '{', 'null', '7', '{}', '{"version":"5.2.0"}', JSON.stringify({ ...SAVED, at: 'now' }), JSON.stringify({ ...SAVED, version: 5 }), JSON.stringify({ ...SAVED, build: undefined })]) {
    expect(readSaved(store(text))).toBeNull();
  }
  expect(readSaved({ ...store(null), getItem: () => { throw new Error('SecurityError'); } })).toBeNull();
});
