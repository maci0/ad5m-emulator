// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { StorageRefused } from '../vm/state-store';
import { notSaved, pageStore, readSaved, type Saved } from './saved';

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

test('a window that stores nothing is named in plain words, other reasons stay', () => {
  const text = notSaved(new StorageRefused(new DOMException('The operation failed for an unknown transient reason', 'UnknownError')));
  expect(text).toBe('The machine was not saved, but it goes on running. This browser window does not let the page store anything. A normal window does.');
  expect(notSaved(new Error('Unplug the USB stick'))).toBe('The machine was not saved: Unplug the USB stick.');
});

test('a browser that does not hand out its storage has no saved machine', () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new DOMException('denied', 'SecurityError'); } });
  try {
    expect(readSaved()).toBeNull();
    expect(() => pageStore().setItem('a', 'b')).toThrow(StorageRefused);
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
