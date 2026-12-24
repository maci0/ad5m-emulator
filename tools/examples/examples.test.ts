// The example prints as they are published: the list tells the truth, the
// printer can run each file, and nothing of the computer that made them is in.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { EXAMPLES as LISTED, nameOnStick } from '../../web/src/disk/examples.ts';
import { examine, movesUnhomed } from '../../web/src/disk/gcode-file.ts';
import { openEdges, volume } from './mesh.ts';
import { EXAMPLES } from './models.ts';
import { BED, HEIGHT } from './settings.ts';

const DIR = join(import.meta.dir, '../../web/src/examples');
const read = (name: string) => readFileSync(join(DIR, name));
const fileOf = (name: string) => name.replaceAll(' ', '-');
/** Klipper 0.11 of the printer and Forge-X know them, or pass over them. */
const KNOWN = /^(?:G[01]|G21|G9[012]|M83|M10[4679]|M140|M190|SET_VELOCITY_LIMIT|START_PRINT|END_PRINT)$/;
const MAX_MM_S = 600;

interface Facts { faults: string[]; filament: number; layers: number; top: number; bed: number[] }

/** Follows a print as the printer would. A fault is told with its line. */
function follow(text: string): Facts {
  const at = { X: 0, Y: 0, Z: HEIGHT, E: 0 };
  const facts: Facts = { faults: [], filament: 0, layers: 0, top: 0, bed: [] };
  let [relative, hot, warm, most, drawn, speed] = [false, false, false, 0, 0, 0];
  for (const [i, line] of text.split('\n').entries()) {
    const fault = (why: string) => facts.faults.push(`${i + 1}: ${why}: ${line}`);
    if (line === ';LAYER_CHANGE') facts.layers++;
    if (line === '' || line.startsWith(';')) continue;
    const [command = '', ...words] = line.split(/\s+/);
    if (!KNOWN.test(command)) fault('not known to the printer');
    if (command === 'G90' || command === 'G91') relative = command === 'G91';
    const value = (key: string) => Number(words.find((w) => w.startsWith(key))?.slice(1) ?? Number.NaN);
    if (command === 'M109') hot = value('S') >= 200;
    if (command === 'M104' && value('S') < 200) hot = false;
    if (command === 'M190') warm = value('S') >= 50;
    if (command === 'M140' || command === 'M190') facts.bed.push(value('S'));
    if (command !== 'G0' && command !== 'G1') continue;
    const from = { ...at };
    for (const word of words) {
      const [key, n] = [word[0], Number(word.slice(1))];
      if (!Number.isFinite(n)) fault('no number');
      if (key === 'F') speed = n / 60;
      else if (key === 'E') { at.E += n; drawn += n; }
      else if (key === 'X' || key === 'Y' || key === 'Z') at[key] = relative ? at[key] + n : n;
      else fault('no axis');
    }
    if (Math.abs(at.X) > BED || Math.abs(at.Y) > BED || at.Z < 0.1 || at.Z > HEIGHT) fault('outside of the printer');
    if (speed <= 0 || speed > MAX_MM_S) fault('speed');
    if (at.E === from.E) continue;
    if (!hot || !warm) fault('cold');
    most = Math.max(most, drawn);
    // What was pulled back comes first, before there is new plastic.
    if (at.X !== from.X || at.Y !== from.Y) {
      if (at.E > from.E) facts.top = Math.max(facts.top, at.Z);
      if (at.E > from.E && most - drawn > 0.01) fault('filament is still pulled back');
    }
  }
  if (hot || facts.bed.at(-1) !== 0) facts.faults.push('the heaters stay on');
  facts.filament = most;
  return facts;
}

test('the list has every example once, the quick ones first, and no file is left over', () => {
  expect(LISTED.map(({ name, line }) => ({ name, line }))).toEqual(EXAMPLES.map(({ name, line }) => ({ name, line })));
  expect(LISTED.map((e) => e.seconds)).toEqual(LISTED.map((e) => e.seconds).sort((a, b) => a - b));
  expect(readdirSync(DIR).sort()).toEqual(['list.json', ...LISTED.flatMap((e) => [`${fileOf(e.name)}.gcode.gzip`, `${fileOf(e.name)}.png`])].sort());
  expect(LISTED.reduce((sum, e) => sum + e.size, 0)).toBeLessThan(500_000);
});

for (const e of EXAMPLES) {
  test(`the model of ${e.name} is closed and stands on the bed`, () => {
    for (const body of e.bodies) expect([openEdges(body), volume(body) > 0]).toEqual([0, true]);
    expect(Math.min(...e.bodies.flat().map((p) => p[2]))).toBeCloseTo(0, 5);
  });
}

for (const e of LISTED) {
  describe(e.name, () => {
    const packed = read(`${fileOf(e.name)}.gcode.gzip`);
    const text = gunzipSync(packed).toString('latin1');

    test('is the file of the list', () => {
      expect([packed.length, createHash('sha256').update(packed).digest('hex'), text.length]).toEqual([e.size, e.sha256, e.bytes]);
      const picture = read(`${fileOf(e.name)}.png`);
      expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([216, 162]);
      expect(picture.length).toBeLessThan(16_000);
    });

    test('the page has nothing to say against it', async () => {
      const file = { name: nameOnStick(e), data: new Blob([text]), modified: new Date(0) };
      expect(await examine(file)).toEqual({ refused: null, warning: null });
      expect(await movesUnhomed(file)).toBe(false);
    });

    test('the display finds time, layers, filament and a picture', () => {
      const of = (key: string) => new RegExp(`^; ${key} ?[=:] (.+)$`, 'm').exec(text)?.[1];
      const time = [...(of('estimated printing time \\(normal mode\\)') ?? '').matchAll(/(\d+)([hms])/g)];
      expect(time.reduce((s, [, n, unit]) => s + Number(n) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1), 0)).toBe(e.seconds);
      expect([Number(of('total layer number')), Number(of('filament used \\[g\\]'))]).toEqual([e.layers, e.grams]);
      expect(text).toMatch(/^;right_extruder_material: PLA\n; layer_height = 0\.[23]\n; sparse_infill_density = \d+%$/m);
      const [, size, lines = ''] = /^; thumbnail begin 140x110 (\d+)\n([^]*?)\n; thumbnail end$/m.exec(text) ?? [];
      const picture = lines.replaceAll(/^; /gm, '').replaceAll('\n', '');
      expect(picture.length).toBe(Number(size));
      expect(Buffer.from(picture, 'base64').subarray(1, 4).toString()).toBe('PNG');
    });

    test('stays within the printer, warm and with filament at the nozzle', () => {
      const { faults, filament, layers, top, bed } = follow(text);
      expect(faults.slice(0, 5)).toEqual([]);
      expect(layers).toBe(e.layers);
      expect(top).toBeGreaterThanOrEqual(0.2);
      expect(new Set(bed.slice(0, -1))).toEqual(new Set([55]));
      expect(Math.abs(filament - e.filamentMm)).toBeLessThan(25);
    });

    test('tells nothing of the computer that made it', () => {
      // A thumbnail is base64, where any letters can come together.
      const plain = text.replace(/^; thumbnail begin[^]*?^; thumbnail end$/m, '');
      expect(/[^\x20-\x7e\n]/.exec(text)).toBeNull();
      expect(plain.split('\n').filter((l) => l.startsWith(';') && !/^;(?:LAYER_CHANGE|TYPE:[A-Za-z ]+)$/.test(l)).length).toBe(14);
      expect(/\/(?:home|Users|tmp|root|var)\/|\\|@|\b\d{1,3}(?:\.\d{1,3}){3}\b|\b20\d\d-\d\d-\d\d\b|\bconfig/i.exec(plain)).toBeNull();
    });
  });
}
