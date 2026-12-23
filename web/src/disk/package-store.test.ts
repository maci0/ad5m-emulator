// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, expect, test } from 'bun:test';
import { loadState, StorageRefused, storeState } from '../vm/state-store';
import { openPackageStore } from './package-store';

const kept = new Map(['caches', 'navigator'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const));
const replace = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, value });
afterEach(() => {
  for (const [key, before] of kept) {
    if (before) Object.defineProperty(globalThis, key, before);
    else Reflect.deleteProperty(globalThis, key);
  }
});
const refuse = () => Promise.reject(new DOMException('The operation is insecure.', 'SecurityError'));

test('a browser that refuses the cache gives no store instead of an error', async () => {
  for (const caches of [undefined, { open: refuse }, { open: async () => ({ keys: refuse }) }]) {
    replace('caches', caches);
    expect(await openPackageStore()).toBeNull();
  }
});

test('a browser that refuses private files refuses to save, and has no saved machine', async () => {
  for (const storage of [undefined, { getDirectory: refuse }]) {
    replace('navigator', { storage });
    await expect(storeState('k', new Uint8Array(4), { startTime: 0, disk: null, history: [] })).rejects.toBeInstanceOf(StorageRefused);
    expect(await loadState('k')).toBeNull();
  }
});
