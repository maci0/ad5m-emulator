// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { detail } from './source';

test('a page that can start a machine does not say that this version cannot', () => {
  expect(detail('simulated', false)).toBe('The official printer firmware is not running in this version yet.');
  expect(detail('simulated', true)).toBe('The official printer firmware is not running now.');
  expect(detail('recording', true)).toBe(detail('recording', false));
});
