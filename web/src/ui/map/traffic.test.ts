// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import { CountRates, dotsPerSecond, fmtRate, LastSeen, UartRates } from './traffic';

describe('CountRates', () => {
  const counts = (...v: number[]) => new Uint32Array(v);

  test('divides by the machine time between two reports', () => {
    const r = new CountRates(2);
    r.update(counts(10, 0, 5, 5), 1.7);
    // The report at 2 s began before the first look, so it gives no rate yet.
    r.update(counts(110, 40, 5, 5), 2);
    expect(r.known).toBe(false);
    expect([...r.reads]).toEqual([0, 0]);
    r.update(counts(110, 40, 5, 5), 2.5);
    r.update(counts(210, 60, 5, 5), 3);
    expect(r.known).toBe(true);
    expect([...r.reads]).toEqual([100, 0]);
    expect([...r.writes]).toEqual([20, 0]);
  });

  test('is unknown without counters and while the clock stands', () => {
    const r = new CountRates(1);
    r.update(null, 1);
    for (let i = 0; i < 50; i++) r.update(counts(7, 0), 1);
    expect(r.known).toBe(false);
  });

  test('is a known zero once nothing was counted for a while', () => {
    const r = new CountRates(1);
    r.update(counts(0, 0), 1);
    r.update(counts(50, 0), 2);
    r.update(counts(100, 0), 3);
    r.update(counts(100, 0), 5);
    expect(r.reads[0]).toBe(50);
    r.update(counts(100, 0), 5.6);
    expect(r.reads[0]).toBe(0);
    expect(r.known).toBe(true);
  });

  test('says when a rate changed, once', () => {
    const r = new CountRates(1);
    const said = (count: number, t: number) => r.update(counts(count, 0), t);
    expect([said(0, 1), said(50, 2), said(50, 2.5)]).toEqual([true, false, false]);
    expect([said(100, 3), said(100, 3.1), said(100, 5)]).toEqual([true, false, false]);
    // The last report is too old: the rate becomes 0.
    expect([said(100, 5.6), said(100, 5.7)]).toEqual([true, false]);
    expect([said(200, 6.6), said(200, 6.7)]).toEqual([true, false]);
  });

  test('survives a wrap; a jump of the clock starts again', () => {
    const r = new CountRates(1);
    r.update(counts(0xfffffff0, 0), 1);
    r.update(counts(0xffffffff, 0), 2);
    r.update(counts(9, 0), 3);
    expect(r.reads[0]).toBe(10);
    r.update(counts(90000, 0), 300);
    expect([r.known, r.reads[0]]).toEqual([false, 0]);
    r.update(counts(90010, 0), 301);
    r.update(counts(90030, 0), 302);
    expect([r.known, r.reads[0]]).toEqual([true, 20]);
    r.update(counts(3, 0), 0.5);
    expect([r.known, r.reads[0]]).toEqual([false, 0]);
  });
});

test('UART bytes are counted by port and direction over one second', () => {
  const u = new UartRates();
  // The panel opens long after the machine was switched on.
  u.tick(900);
  const byte = { vtimeUs: 0, port: 5, dir: 1 as const, byte: 0x7e };
  u.add(Array.from({ length: 30 }, () => byte));
  u.tick(900.2);
  expect(u.rate(5, 1)).toBe(30);
  expect(u.rate(5, 0)).toBe(0);
  expect(u.known).toBe(false);
  for (let i = 1; i <= 5; i++) u.tick(900.2 + i * 0.21);
  expect(u.known).toBe(true);
  expect(u.rate(5, 1)).toBe(0);
});

test('the last access is kept by core and address', () => {
  const s = new LastSeen();
  expect(s.any).toBe(false);
  s.add([{ vtimeUs: 0, addr: 0x40013804, value: 7, core: 1, isWrite: true, size: 4, region: 0 }], 5);
  expect(s.get(1, 0x40013804)).toEqual({ value: 7, isWrite: true, at: 5 });
  expect(s.get(2, 0x40013804)).toBeUndefined();
});

test('no accesses, no dots', () => {
  expect(dotsPerSecond(0)).toBe(0);
  expect(dotsPerSecond(1e6)).toBeLessThan(8);
  expect([0, 4.2, 40, 1200, 350000, 3.4e6].map(fmtRate)).toEqual(['0', '4.2', '40', '1.2k', '350k', '3.4M']);
});
