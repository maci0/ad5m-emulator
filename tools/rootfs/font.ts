// WenQuanYi Micro Hei with visible degree Celsius and Fahrenheit signs.
//
// The font maps U+2103 and U+2109 to empty glyphs, so the temperatures in the
// UI had no unit. Both become composites of the font's own degree sign and
// letter in the original advance width. All other glyphs, tables and hints stay.
// Table layouts: OpenType specification 1.9, chapters "glyf" to "maxp".
// SPDX-License-Identifier: GPL-2.0-or-later

/** Of a composite glyph: words as arguments, which are x and y, rounded to the grid. */
const COMPONENT = 0x0001 | 0x0002 | 0x0004;
const MORE_COMPONENTS = 0x0020;
const CHECKSUM_MAGIC = 0xb1b0afba;

const sumOf = (data: Buffer): number => {
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum = (sum + data.readUInt32BE(i)) >>> 0;
  return sum;
};
const whole = (data: Buffer): Buffer => Buffer.concat([data, Buffer.alloc(-data.length & 3)]);

/** The tables of the first font in a collection. */
function tablesOf(ttc: Buffer): Map<string, Buffer> {
  if (ttc.toString('latin1', 0, 4) !== 'ttcf') throw new Error('font: not a collection');
  const at = ttc.readUInt32BE(12);
  const tables = new Map<string, Buffer>();
  for (let i = 0; i < ttc.readUInt16BE(at + 4); i++) {
    const row = at + 12 + 16 * i;
    const offset = ttc.readUInt32BE(row + 8);
    tables.set(ttc.toString('latin1', row, row + 4), Buffer.from(ttc.subarray(offset, offset + ttc.readUInt32BE(row + 12))));
  }
  return tables;
}

/** The glyph of a character of the basic plane, from the Windows subtable of format 4. */
function glyphOf(cmap: Buffer, code: number): number {
  for (let i = 0; i < cmap.readUInt16BE(2); i++) {
    const row = 4 + 8 * i;
    if (cmap.readUInt16BE(row) !== 3 || cmap.readUInt16BE(row + 2) !== 1) continue;
    const at = cmap.readUInt32BE(row + 4);
    if (cmap.readUInt16BE(at) !== 4) break;
    const twice = cmap.readUInt16BE(at + 6);
    for (let s = 0; s < twice; s += 2) {
      if (code > cmap.readUInt16BE(at + 14 + s)) continue;
      const first = cmap.readUInt16BE(at + 16 + twice + s);
      const delta = cmap.readUInt16BE(at + 16 + 2 * twice + s);
      const range = at + 16 + 3 * twice + s;
      const jump = cmap.readUInt16BE(range);
      const glyph = code < first ? 0 : jump ? cmap.readUInt16BE(range + jump + 2 * (code - first)) : code;
      if (glyph) return (glyph + delta) & 0xffff;
      break;
    }
  }
  throw new Error(`font: no glyph for U+${code.toString(16)}`);
}

function assemble(tables: Map<string, Buffer>): Buffer {
  const names = [...tables.keys()].sort();
  const log = Math.floor(Math.log2(names.length));
  const head = tables.get('head')!;
  head.writeUInt32BE(0, 8);
  const directory = Buffer.alloc(12 + 16 * names.length);
  directory.writeUInt32BE(0x00010000, 0);
  directory.writeUInt16BE(names.length, 4);
  directory.writeUInt16BE(16 << log, 6);
  directory.writeUInt16BE(log, 8);
  directory.writeUInt16BE(16 * names.length - (16 << log), 10);
  let offset = directory.length;
  names.forEach((name, i) => {
    const data = tables.get(name)!;
    const row = 12 + 16 * i;
    directory.write(name, row, 'latin1');
    directory.writeUInt32BE(sumOf(whole(data)), row + 4);
    directory.writeUInt32BE(offset, row + 8);
    directory.writeUInt32BE(data.length, row + 12);
    offset += whole(data).length;
  });
  const font = (): Buffer => Buffer.concat([directory, ...names.map((name) => whole(tables.get(name)!))]);
  head.writeUInt32BE((CHECKSUM_MAGIC - sumOf(font())) >>> 0, 8);
  return font();
}

/** The first font of the collection as a file of its own, with both signs. */
export function withTemperatureSigns(ttc: Buffer): Buffer {
  const tables = tablesOf(ttc);
  const table = (name: string): Buffer => {
    const data = tables.get(name);
    if (!data) throw new Error(`font: no table ${name}`);
    return data;
  };
  const [head, maxp, hmtx, cmap, loca] = [table('head'), table('maxp'), table('hmtx'), table('cmap'), table('loca')];
  if (head.readUInt16BE(50) !== 1) throw new Error('font: loca has no long offsets');
  const wide = table('hhea').readUInt16BE(34);
  const start = (glyph: number): number => loca.readUInt32BE(4 * glyph);
  for (const [code, letter] of [[0x2103, 'C'], [0x2109, 'F']] as const) {
    const glyph = glyphOf(cmap, code);
    const glyf = table('glyf');
    const at = start(glyph);
    if (start(glyph + 1) !== at) throw new Error(`font: U+${code.toString(16)} is no longer empty, drop the fix`);
    const parts = [
      { glyph: glyphOf(cmap, 0xb0), x: -60 },
      { glyph: glyphOf(cmap, letter.charCodeAt(0)), x: 800 },
    ].map(({ glyph: part, x }) => {
      const from = start(part);
      const contours = glyf.readInt16BE(from);
      if (contours <= 0) throw new Error('font: a part is not a simple glyph');
      const [left, bottom, right, top] = [2, 4, 6, 8].map((i) => glyf.readInt16BE(from + i)) as [number, number, number, number];
      return { glyph: part, x, contours, points: glyf.readUInt16BE(from + 8 + 2 * contours) + 1, left: left + x, bottom, right: right + x, top };
    });
    const made = Buffer.alloc(10 + 8 * parts.length);
    const low = Math.min(...parts.map((p) => p.left));
    [-1, low, Math.min(...parts.map((p) => p.bottom)), Math.max(...parts.map((p) => p.right)), Math.max(...parts.map((p) => p.top))].forEach((v, i) => made.writeInt16BE(v, 2 * i));
    parts.forEach((p, i) => {
      made.writeUInt16BE(COMPONENT | (i + 1 < parts.length ? MORE_COMPONENTS : 0), 10 + 8 * i);
      made.writeUInt16BE(p.glyph, 12 + 8 * i);
      made.writeInt16BE(p.x, 14 + 8 * i);
    });
    const data = whole(made);
    tables.set('glyf', Buffer.concat([glyf.subarray(0, at), data, glyf.subarray(at)]));
    for (let i = 4 * (glyph + 1); i < loca.length; i += 4) loca.writeUInt32BE(loca.readUInt32BE(i) + data.length, i);
    hmtx.writeInt16BE(low, glyph < wide ? 4 * glyph + 2 : 4 * wide + 2 * (glyph - wide));
    // What a rasterizer makes room for: points and contours of a composite, its
    // parts, and the depth.
    const sum = (of: 'points' | 'contours'): number => parts.reduce((n, p) => n + p[of], 0);
    for (const [field, value] of [[10, sum('points')], [12, sum('contours')], [28, parts.length], [30, 1]] as const) maxp.writeUInt16BE(Math.max(maxp.readUInt16BE(field), value), field);
  }
  return assemble(tables);
}
