// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { pack, unpack } from './plastic-store';

const PRINT = {
  count: 2, tEnd: new Float64Array([1.5, 2.25]), meta: new Uint32Array([1, 0xff000003]),
  f32: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
};

test('a print is the same after packing', async () => {
  expect(unpack(await pack(PRINT).arrayBuffer())).toEqual(PRINT);
});

test('incomplete data gives no print', async () => {
  const data = await pack(PRINT).arrayBuffer();
  for (const n of [0, 4, 8, 20, data.byteLength - 4]) expect(unpack(data.slice(0, n))).toBeNull();
  expect(unpack(new ArrayBuffer(8))).toBeNull();
});
