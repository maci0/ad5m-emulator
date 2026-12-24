// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { keepFiles } from './private-window';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('the files of the page are touched again and again, also after a refusal', async () => {
  let touched = 0;
  const root = { async *keys() { yield 'ad5m-stick'; } } as unknown as FileSystemDirectoryHandle;
  keepFiles({ getDirectory: async () => { if (++touched === 1) throw new DOMException('', 'SecurityError'); return root; } }, 5);
  expect(touched).toBe(0);
  for (let i = 0; i < 200 && touched < 3; i++) await wait(5);
  expect(touched).toBeGreaterThanOrEqual(3);
});

test('a window without a place for files is left alone', () => {
  expect(() => keepFiles(undefined)).not.toThrow();
  expect(() => keepFiles({})).not.toThrow();
});
