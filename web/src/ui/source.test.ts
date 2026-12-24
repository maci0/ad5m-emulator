// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import type { OpeningState } from '../twin/opening';
import type { Printer } from './printers';
import { aboutStart, detail, leaveText, told, touchHint } from './source';

test('a page that can start a machine does not say that this version cannot', () => {
  expect(detail('simulated', false)).toBe('The official printer firmware is not running in this version yet.');
  expect(detail('simulated', true)).toBe('The official printer firmware is not running now.');
  expect(detail('recording', true)).toBe(detail('recording', false));
});

const STEPS = (n: number) => ['kernel', 'system', 'display', 'klipper', 'ready'].map((name, i) => ({ name, at: i < n ? i : null }));
const words = (t: ReturnType<typeof told>) => [t.brief.join(''), t.act, t.share];

test('the switch tells how far the real firmware is', () => {
  const idle = { source: 'recording', ended: false } as const;
  const live = { source: 'live', ended: false } as const;
  expect(words(told(idle, null, null, null))).toEqual(['', null, null]);
  expect(words(told(idle, null, null, { phase: 'choose', error: null }))).toEqual(['', null, null]);
  expect(words(told(idle, null, null, { phase: 'connect', version: '5.2.0', trouble: null }))).toEqual(['loading', 'Progress', 0]);
  expect(words(told(idle, null, null, { phase: 'download', version: '5.2.0', source: { id: 'a', label: 'a', url: '', kind: 'archive' }, vendorRefused: true, done: 17e6, total: 68e6, trouble: null }))).toEqual(['loading, 25 %', 'Progress', 0.25]);
  // It starts while the recording goes on, then is shown before it is ready. The time does not jump there.
  const starting = { done: false, ended: null, waited: 43.7, steps: STEPS(2) };
  expect(words(told(idle, starting, null, null))).toEqual(['starting, 0:43', 'Progress', 0.4]);
  // A try that goes on by itself is no news, one that waits for the visitor is.
  expect(words(told(idle, { ...starting, trouble: { text: 'x', state: 'again' } }, null, null))).toEqual(['starting, 0:43', 'Progress', 0.4]);
  for (const s of [idle, live]) expect(words(told(s, { ...starting, trouble: { text: 'x', state: 'stopped' } }, null, null))).toEqual(['waiting for a file', 'Progress', 0.4]);
  expect(words(told(live, starting, null, null))).toEqual(['starting, 0:43', 'Progress', 0.4]);
  const rate = { x: 0.834, atNs: 83_000_000_000n };
  expect(words(told(live, starting, rate, null))).toEqual(['starting, 0.83×, 0:43', 'Progress', 0.4]);
  // A phone leaves the second part out: with it the label lay over "Instruments".
  expect(told(live, starting, rate, null).brief).toEqual(['starting', ', 0.83×', ', 0:43']);
  expect(told(live, { ...starting, installs: true }, rate, null).brief[0]).toBe('installing');
  expect(words(told(live, { ...starting, done: true, steps: STEPS(5) }, rate, null))).toEqual(['0.83× speed, 1:23', 'Save or stop', null]);
  expect(words(told({ source: 'live', ended: true }, { ...starting, ended: 'it aborted' }, null, null))).toEqual(['stopped', 'Start again', null]);
});

test('a display that the printer has dimmed is not taken for a broken one', () => {
  const live = { source: 'live', ended: false } as OpeningState;
  expect(touchHint(live, false, false, true)).toBe('The printer has dimmed its display. Click it to light it up.');
  expect(touchHint(live, true, false, true)).toContain('Touch it');
  expect(touchHint(live, true)).toBe('Touch the display.');
  expect(touchHint(live, false, true, true)).toContain('switched off');
  expect(touchHint({ ...live, ended: true }, false, false, true)).toContain('has stopped');
  expect(touchHint({ ...live, source: 'recording' }, false, false, true)).not.toContain('dimmed');
});

test('the question before the recording says what is lost', () => {
  expect(leaveText(true, true)).toBe('This switches the printer off. Its disk stays in this browser. What it does at the moment, for example a print, is lost, unless you save it first.');
  expect(leaveText(false, false)).toBe('This switches the printer off. Nothing of it is kept.');
  expect(leaveText(true, false, true)).toStartWith('The address now holds a link to another printer. Opening it switches this one off. Its disk stays');
});

test('the way to an updated printer from the version that it was delivered with names both', () => {
  const pack = { name: 'a', version: '5.1.9', offered: true } as Printer['base'];
  const printer: Printer = { id: 'd', version: '5.1.9', recipe: 'a', forgeX: null, software: null, used: 1, bytes: 5, length: 100, base: pack };
  expect(aboutStart('5.1.9', [printer])).toBe('Your printer with firmware 5.1.9 goes on with its disk as you left it.');
  expect(aboutStart('5.1.9', [{ ...printer, software: '5.2.0' }])).toBe('Your printer with firmware 5.2.0 (delivered with 5.1.9) goes on with its disk as you left it.');
});
