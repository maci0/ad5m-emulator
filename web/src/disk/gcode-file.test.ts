// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, test } from 'bun:test';
import { examine, movesUnhomed, readable, shownBy, wayText } from './gcode-file';

const look = (name: string, ...parts: (string | Uint8Array<ArrayBuffer>)[]) => examine({ name, data: new Blob(parts) });
const GOOD = { refused: null, warning: null };
const MOVES = 'G1 X1 Y1 E1\n'.repeat(100_000);

/** The end of a zip file with these names. */
function zip(...names: string[]): Uint8Array<ArrayBuffer> {
  const list = names.map((n) => {
    const b = Buffer.alloc(46 + n.length);
    b.writeUInt32LE(0x02014b50, 0);
    b.writeUInt16LE(n.length, 28);
    b.write(n, 46, 'latin1');
    return b;
  });
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(Buffer.concat(list).length, 12);
  end.writeUInt32LE(4, 16);
  return new Uint8Array(Buffer.concat([Buffer.from('data'), ...list, end]));
}

describe('a file to print', () => {
  test('sliced for this printer', async () => {
    expect(await look('a.gcode', 'G28\n', MOVES, '; printer_model = Flashforge Adventurer 5M Pro\n; bed_shape = -110x-110,110x-110,110x110,-110x110\n')).toEqual(GOOD);
    expect(await look('a.gcode', 'G28\n')).toEqual(GOOD);
    expect(await look('a.gx', new Uint8Array([0x78, 0x67, 0, 255, 254]))).toEqual(GOOD);
  });
  test('sliced for another one', async () => {
    for (const parts of [['; printer_model = MK4\n', MOVES], [MOVES, '; printer_model = MK4\n']]) expect((await look('a.gcode', ...parts)).warning).toContain('sliced for MK4, not for the Adventurer 5M Pro');
    expect((await look('a.gcode', MOVES, '; printable_area = 0x0,250x0,250x210,0x210\n')).warning).toContain('another bed');
    expect(await look('a.gcode', '; printable_area = -110x-110,110x-110,110x110,-110x110\n')).toEqual(GOOD);
  });
  test('that is none', async () => {
    for (const name of ['a.stl', 'a.STEP', 'a.obj']) expect((await look(name, 'x')).refused).toContain('Slice it first');
    expect((await look('a.bgcode', 'x')).refused).toContain('binary');
    expect((await look('a.gcode', 'GCDE\u0001')).refused).toContain('binary');
    expect((await look('a.gcode')).refused).toContain('empty');
  });
  test('3MF needs a sliced plate', async () => {
    expect(await look('a.gcode.3mf', zip('3D/3dmodel.model', 'Metadata/plate_1.gcode'))).toEqual(GOOD);
    for (const bad of [zip('3D/3dmodel.model', 'Metadata/plate_1.png'), 'no zip', new Uint8Array(100_000)]) expect((await look('a.3mf', bad)).refused).toContain('no G-code');
    const lies = zip('Metadata/plate_1.gcode');
    new DataView(lies.buffer).setUint32(lies.length - 6, 0xfffffff0, true);
    expect((await look('a.3mf', lies)).refused).toContain('no G-code');
  });
});

test('names that the display cannot show', () => {
  const none = new Set<string>();
  for (const name of ['Würfel (1).gcode', 'куб.gx', '立方体.gcode', 'かたかな.gcode', '한국어.gcode', 'Việt.gcode', 'a#1.gcode', '3.gcode']) expect(readable(name, none)).toBe(name);
  expect(readable('smile\u{1f600}.gcode', none)).toBe('smile.gcode');
  expect(readable('\u05e2\u05d1\u05e8.gcode', none)).toBe('print.gcode');
  for (const word of ['\u0e44\u0e17\u0e22', '\u0627\u0644\u0639', '\u0939\u093f\u0928', '\u10e5\u10d0\u10e0', '\u0540\u0561\u0575']) expect(readable(`${word} 1.gcode`, none)).toBe('1.gcode');
  expect(readable('\u{1f600}.gx', new Set(['PRINT.GX', 'PRINT 2.GX']))).toBe('print 3.gx');
});

test('a name that the display of Forge-X leaves blank', () => {
  const on = (name: string, ...taken: string[]) => readable(name, new Set(taken), true);
  for (const name of ['Würfel (1).gcode', 'куб.gcode', 'Größe-é_#1.gcode', 'їжак.g', 'Œuvre – “a”.gco']) expect(on(name)).toBe(name);
  for (const name of ['立方体.gcode', 'かたかな.gcode', '한국어.gcode', 'Χιόνι.gcode', '\u05e2\u05d1\u05e8.gcode', '\u{1f600}.gcode']) expect(on(name)).toBe('print.gcode');
  expect(on('雪花.gcode', 'PRINT.GCODE')).toBe('print 2.gcode');
  expect(on('Věž 2.gcode')).toBe('Vez 2.gcode');
  expect(on('Việt.gcode')).toBe('Viet.gcode');
  // From a Mac: the letter and its accent as two signs.
  expect(on('Gro\u0308ße.gcode')).toBe('Größe.gcode');
});

test('a file that Forge-X stops because nothing homes the printer', async () => {
  const unhomed = (text: string, name = 'a.gcode') => movesUnhomed({ name, data: new Blob([text]) });
  // As OrcaSlicer's own profile for this printer begins.
  const own = 'M190 S55\nM109 S210\nG90\nM83\nG1 Z5 F6000\nG1 E-0.2 F800\nG1 X110 Y-110 F6000\n';
  expect(await unhomed(own)).toBe(true);
  expect(await unhomed(`${own}G28\n`)).toBe(true);
  for (const home of ['G28', '  g28 X Y', 'START_PRINT EXTRUDER_TEMP=210 BED_TEMP=55']) expect(await unhomed(`${home}\n${own}`)).toBe(false);
  // Only a comment names it.
  expect(await unhomed(`; machine_start_gcode = G28\n;G28\n${own}`)).toBe(true);
  expect(await unhomed('G1 E-2 F800 ; X\nG28\nG1 X1\n')).toBe(false);
  // No move in it, or not text for Klipper.
  expect(await unhomed('M104 S0\n')).toBe(false);
  expect(await unhomed(own, 'a.gx')).toBe(false);
});

test('whose display it is', () => {
  expect(shownBy('1.4.2', false, false)).toBe('forge-x');
  // Taken off or skipped in this start: the disk was read before it.
  expect(shownBy('1.4.2', false, true)).toBe('official');
  expect(shownBy(null, false, false)).toBe('official');
  // An own image without a Forge-X of a known version can still have another display.
  expect(shownBy(null, true, false)).toBeNull();
  expect(shownBy(null, true, true)).toBe('official');
  expect(shownBy(undefined, false, false)).toBeNull();
});

test('the way on the display', () => {
  expect(wayText(['a.gx'], 'official', false)).not.toContain('Forge-X');
  expect(wayText(['a.gcode'], 'forge-x', true)).toBe("On the display: MENU, PRINT FILES, USB, a.gcode, START PRINT. If it still welcomes you: I'LL SET IT UP MYSELF, SKIP SETUP.");
  expect(wayText(['a.gcode'], 'forge-x', false)).toBe('Forge-X cannot read the stick. Print with the official firmware instead.');
  expect(wayText(['a.gcode'], 'forge-x', true, ['a.gcode'])).toBe('Forge-X will stop a.gcode with "Must home axis first". Put START_PRINT into the start G-code of the slicer and slice again.');
  expect(wayText(['a.g', 'b.g', 'c.g', 'd.g', 'e.g'], 'forge-x', true, ['a.g', 'b.g', 'c.g', 'd.g'])).toMatch(/stop a.g, b.g, c.g and 1 more with .* For any other: MENU, PRINT FILES, USB, the file, START PRINT\.$/);
  // Its display lists .gcode, .g and .gco.
  expect(wayText(['a.gx'], 'forge-x', true)).toBe('The display of Forge-X does not list a.gx. Export from the slicer as .gcode, or print with the official firmware.');
  expect(wayText(['a.gcode.3mf', 'b.GCODE'], 'forge-x', true)).toMatch(/does not list a\.gcode\.3mf\. .* For any other: MENU, PRINT FILES, USB, the file, START PRINT\.$/);
  for (const shown of ['official', null] as const) expect(wayText(['a.gcode'], shown, true, ['a.gcode'])).not.toContain('Must home');
  expect(wayText(['a.g', 'b.g'], null, false)).toContain('With Forge-X: its display cannot read the stick.');
});
