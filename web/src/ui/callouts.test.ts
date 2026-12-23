// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { placed } from './callouts';

const parts = ['lid', 'panel', 'door', 'fan', 'base'].map((name, i) => ({ name, key: i % 2 === 0 }));
const names = (room: number) => placed(parts, room).map((p) => p.name);

test('a full column of names keeps the key parts and its order', () => {
  expect(names(9)).toEqual(['lid', 'panel', 'door', 'fan', 'base']);
  expect(names(4)).toEqual(['lid', 'panel', 'door', 'base']);
  expect(names(3)).toEqual(['lid', 'door', 'base']);
  expect(names(2)).toEqual(['lid', 'door']);
  expect(names(0)).toEqual([]);
  expect(names(-3)).toEqual([]);
});
