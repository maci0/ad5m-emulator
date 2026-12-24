// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { takes } from './room';

/** A browser that says it has `says` bytes and takes `gives`. */
function browser(says: number, gives: number, no: () => Error = () => new DOMException('No space available for this operation', 'QuotaExceededError')) {
  const files = new Set<string>();
  const open = { count: 0 };
  const writable = {
    truncate: async (n: number) => { if (n > gives) throw no(); },
    abort: async () => { open.count--; },
  };
  const dir = {
    getFileHandle: async (name: string) => { files.add(name); return { createWritable: async () => { open.count++; return writable; } }; },
    removeEntry: async (name: string) => { files.delete(name); },
  };
  const storage = { estimate: async () => ({ quota: says + 5, usage: 5 }), getDirectory: async () => dir as unknown as FileSystemDirectoryHandle };
  return { storage, files, open };
}

test('a private window that promises 10 GiB and takes 1 GB is found out, and nothing is left behind', async () => {
  const { storage, files, open } = browser(10 * 2 ** 30, 1e9);
  expect([await takes(1.5e9, storage), await takes(0.8e9, storage)]).toEqual([false, true]);
  expect([files.size, open.count]).toEqual([0, 0]);
});

test('a browser that says itself that it is full is not asked for a file', async () => {
  const { storage } = browser(1e9, 1e9);
  expect(await takes(1.5e9, { ...storage, getDirectory: () => Promise.reject(new Error('asked')) })).toBe(false);
});

test('where no file can be made, the figure of the browser counts', async () => {
  const { storage, files } = browser(2e9, 1e9, () => new TypeError('broken'));
  const none = { ...storage, getDirectory: () => Promise.reject(new DOMException('no store', 'UnknownError')) };
  expect([await takes(1.5e9, storage), await takes(1.5e9, none), await takes(3e9, none), files.size]).toEqual([true, true, false, 0]);
});

test('a browser without a figure gives no answer', async () => {
  const { storage } = browser(2e9, 2e9);
  expect([await takes(1, {}), await takes(1, { ...storage, estimate: () => Promise.reject(new TypeError('no')) })]).toEqual([null, null]);
});
