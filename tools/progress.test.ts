// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { Progress } from './progress.ts';

function shown(isTTY: boolean) {
  let text = '';
  const p = new Progress({ isTTY, write: (s: string | Uint8Array) => { text += String(s); return true; } });
  p.plan('a', 30_000_000);
  p.plan('b', 70_000_000);
  p.say('Getting a');
  p.at('a', 10_000_000);
  p.say('Getting b');
  const sum = p.text();
  p.end();
  return { text, sum };
}

test('a terminal gets one line that counts all files, below the messages', () => {
  expect(shown(true)).toEqual({ text: '\r\x1b[KGetting a\n\r\x1b[K10 MB of 100 MB\r\x1b[KGetting b\n\r\x1b[K', sum: '10 MB of 100 MB' });
});

test('a file gets the messages only', () => {
  expect(shown(false).text).toBe('Getting a\nGetting b\n');
});
