// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { fmtFixed } from './visibility';

test('a rounded 0 has no minus', () => {
  expect(fmtFixed(-0.04, 1)).toBe('0.0');
  expect(fmtFixed(-0.4, 0)).toBe('0');
  expect(fmtFixed(-0.06, 1)).toBe('-0.1');
  expect(fmtFixed(83.2, 2)).toBe('83.20');
});
