// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import { CountRates, dotsPerSecond, fmtRate, LastSeen, UartRates } from './traffic';

describe('CountRates', () => {
  test('divides by the machine time between two reports', () => {
    const r = new CountRates(2);
    r.update(new Uint32Array([10, 0, 5, 5]), 1);
    expect([...r.reads]).toEqual([0, 0]);
    r.update(new Uint32Array([10, 0, 5, 5]), 1.5);
    r.update(new Uint32Array([110, 40, 5, 5]), 2);
    expect([...r.reads]).toEqual([100, 0]);
    expect([...r.writes]).toEqual([40, 0]);
  });

  test('is silent without counters and after they stop', () => {
    const r = new CountRates(1);
    r.update(null, 1);
    r.update(new Uint32Array([0, 0]), 1);
    r.update(new Uint32Array([50, 0]), 2);
    expect(r.reads[0]).toBe(50);
    r.update(new Uint32Array([50, 0]), 3);
    expect(r.reads[0]).toBe(50);
    r.update(new Uint32Array([50, 0]), 5);
    expect(r.reads[0]).toBe(0);
  });

  test('survives a wrap and a rewind', () => {
    const r = new CountRates(1);
    r.update(new Uint32Array([0xffffffff, 0]), 1);
    r.update(new Uint32Array([9, 0]), 2);
    expect(r.reads[0]).toBe(10);
    r.update(new Uint32Array([3, 0]), 0.5);
    expect(r.reads[0]).toBe(0);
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
  for (let i = 1; i <= 5; i++) u.tick(900.2 + i * 0.21);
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
