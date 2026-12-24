// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { newerOf, newerText } from './newer';

test('only a version is shown, and with the command', () => {
  expect(newerOf({ newer: '1.10.0' })).toBe('1.10.0');
  for (const no of [{ newer: null }, { newer: '1.0.0\u001b[2J' }, { newer: '<b>1</b>' }, {}, null, 'x']) expect(newerOf(no)).toBeNull();
  expect(newerText('1.10.0')).toEndWith('ad5m-emulator update');
});
