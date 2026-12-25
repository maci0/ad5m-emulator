// Parts of tools/rootfs that need no build of the base system.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTemperatureSigns } from '../../tools/rootfs/font.ts';
import { parseCsv } from '../../tools/rootfs/make-manifest.ts';
import { Rules, walk } from '../../tools/rootfs/rules.ts';

const shorts = (...values: number[]): Buffer => {
  const out = Buffer.alloc(2 * values.length);
  values.forEach((v, i) => out.writeUInt16BE(v & 0xffff, 2 * i));
  return out;
};
const longs = (...values: number[]): Buffer => {
  const out = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => out.writeUInt32BE(v, 4 * i));
  return out;
};

/** Glyphs: 0 nothing, 1 "C", 2 "F", 3 degree, 4 U+2103, 5 U+2109 (both empty), 6 one behind them. */
function collection(celsius: Buffer = Buffer.alloc(0)): Buffer {
  // One contour of three points in the box; the points themselves are not read.
  const glyph = (...box: [number, number, number, number]): Buffer => Buffer.concat([shorts(1, ...box, 2, 0), Buffer.alloc(2)]);
  const glyphs = [Buffer.alloc(0), glyph(50, -10, 600, 700), glyph(70, 0, 500, 720), glyph(80, 400, 300, 710), celsius, Buffer.alloc(0), glyph(1, 2, 3, 4)];
  const starts = glyphs.map((_, i) => glyphs.slice(0, i).reduce((n, g) => n + g.length, 0));
  const glyf = Buffer.concat(glyphs);
  const head = Buffer.alloc(54);
  head.writeUInt16BE(1, 50);
  const hhea = Buffer.alloc(36);
  hhea.writeUInt16BE(5, 34);
  const chars = [[0x43, 1], [0x46, 2], [0xb0, 3], [0x2103, 4], [0x2109, 5]] as const;
  const [ends, deltas] = [[...chars.map(([c]) => c), 0xffff], [...chars.map(([c, g]) => g - c), 1]];
  const segments = shorts(4, 0, 0, 2 * ends.length, 0, 0, 0, ...ends, 0, ...ends, ...deltas, ...ends.map(() => 0));
  const tables: Record<string, Buffer> = {
    cmap: Buffer.concat([shorts(0, 1, 3, 1), longs(12), segments]),
    glyf,
    head,
    hhea,
    hmtx: shorts(1000, 0, 700, 50, 600, 70, 400, 80, 1500, 0, 0, 1),
    loca: longs(...starts, glyf.length),
    maxp: Buffer.alloc(32),
    name: Buffer.from('kept'),
  };
  const names = Object.keys(tables);
  const rows: Buffer[] = [];
  let at = 16 + 12 + 16 * names.length;
  for (const name of names) {
    rows.push(Buffer.from(name), longs(0, at, tables[name]!.length));
    at += tables[name]!.length;
  }
  return Buffer.concat([Buffer.from('ttcf'), longs(0x10000, 1, 16), longs(0x10000), shorts(names.length, 0, 0, 0), ...rows, ...Object.values(tables)]);
}

describe('the font', () => {
  const made = withTemperatureSigns(collection());
  const table = (name: string): Buffer => {
    const row = made.indexOf(name, 12);
    return made.subarray(made.readUInt32BE(row + 8), made.readUInt32BE(row + 8) + made.readUInt32BE(row + 12));
  };
  const glyph = (n: number): Buffer => table('glyf').subarray(table('loca').readUInt32BE(4 * n), table('loca').readUInt32BE(4 * n + 4));

  test('has both signs as degree and letter, in the box and with the bearing of both', () => {
    for (const [sign, letter, box] of [[4, 1, [20, -10, 1400, 710]], [5, 2, [20, 0, 1300, 720]]] as const) {
      expect(glyph(sign).subarray(0, 26).equals(shorts(-1, ...box, 0x27, 3, -60, 0, 0x07, letter, 800, 0))).toBe(true);
    }
    expect(table('hmtx').equals(shorts(1000, 0, 700, 50, 600, 70, 400, 80, 1500, 20, 20, 1))).toBe(true);
  });

  test('keeps the other glyphs and tables', () => {
    expect([1, 2, 3, 6].map((n) => glyph(n).readInt16BE(2))).toEqual([50, 70, 80, 1]);
    expect(table('name').toString()).toBe('kept');
  });

  test('has the checksums of the format', () => {
    let sum = 0;
    for (let i = 0; i < made.length; i += 4) sum = (sum + made.readUInt32BE(i)) >>> 0;
    expect(sum).toBe(0xb1b0afba);
  });

  test('is refused when upstream has a sign of its own', () => {
    expect(() => withTemperatureSigns(collection(Buffer.alloc(16, 1)))).toThrow('U+2103 is no longer empty');
  });
});

test('an exact path wins over a glob, the first glob over the next, and what matches nothing is named', () => {
  const rules = new Rules([['opt/*', 'first'], ['opt/a/*', 'second'], ['opt/a/b', 'exact'], ['gone', 'x']]);
  expect(['opt/a/b', 'opt/a/c', 'etc/x'].map((p) => rules.find(p))).toEqual(['exact', 'first', undefined]);
  expect(rules.unused()).toEqual(['gone', 'opt/a/*']);
});

test('cells of a CSV with quotes, commas and empty ones', () => {
  expect(parseCsv('"A","B","C"\r\n"a, b","say ""x""",\r\n1,,"3"\n').map((r) => [...r])).toEqual([
    [['A', 'a, b'], ['B', 'say "x"'], ['C', '']],
    [['A', '1'], ['B', ''], ['C', '3']],
  ]);
  expect(() => parseCsv('a,b\n1,2,3\n')).toThrow('different lengths');
});

describe('a tree', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ad5m-rootfs-'));
    mkdirSync(join(dir, 'a/b'), { recursive: true });
    writeFileSync(join(dir, 'a/b/c'), '');
    writeFileSync(join(dir, 'a.x'), '');
    symlinkSync('a', join(dir, 'l'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('is listed sorted by whole paths, and links are not followed', () => {
    expect(walk(dir)).toEqual(['a', 'a.x', 'a/b', 'a/b/c', 'l']);
  });
});
