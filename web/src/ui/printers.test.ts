// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { knownPacks, type PublishedPacks, recipeAt } from '../disk/published';
import { diskText, doneText } from './disks';
import { type Base, lastUsed, PackFinder, type Printer, withBase } from './printers';
import { aboutStart } from './source';

const pin = (c: string, size = 1) => ({ size, sha256: c.repeat(64) });
/** Release 3 has a new pack for 5.2.0 only. */
const LIST: PublishedPacks = {
  release: 'r3', sources: [], packs: [{ version: '5.2.0', recipe: pin('c'), pack: pin('0', 30) }, { version: '5.1.9', recipe: pin('b'), pack: pin('0') }],
  earlier: [{ release: 'r2', sources: [], packs: [{ version: '5.2.0', recipe: pin('a'), pack: pin('0', 20) }, { version: '5.1.9', recipe: pin('b'), pack: pin('0') }] }],
};
const known = knownPacks(LIST);
const named = (c: string) => known.find((p) => p.name === c.repeat(12))!;
const printer = (id: string, version: string | null, base: Base, used = 1): Printer => ({ id, version, recipe: null, forgeX: null, software: null, used, bytes: 5e6, length: 100, base });
const finder = (load = async (p: { name: string }) => `id-${p.name}`, updated = false) => new PackFinder(known, load, async () => updated);

test('the packs of earlier releases are known, each once, and only the present ones are offered', () => {
  expect(known.map((p) => [p.version, p.name[0], p.release, p.offered, p.old, p.bytes])).toEqual([
    ['5.2.0', 'c', 'r3', true, false, 30], ['5.1.9', 'b', 'r3', true, false, 1], ['5.2.0', 'a', 'r2', false, true, 20]]);
  expect(recipeAt(`https://x.example/y/firmware/5.2.0-${'a'.repeat(12)}/base.pack`)).toBe('a'.repeat(12));
  expect(recipeAt('https://x.example/base.pack')).toBeNull();
});

test('a printer goes on with the pack it was made with, never with another of its version', async () => {
  const f = finder();
  const noted = (recipe: string) => ({ id: 'x', version: '5.2.0', recipe });
  expect(f.now(noted('a'.repeat(12)))).toBe(named('a'));
  expect(await f.find(noted('d'.repeat(12)))).toBe('gone');
  // Without a note, as every printer from before: by the hash of the recipe.
  const old = { id: `id-${'a'.repeat(12)}`, version: '5.2.0', recipe: null };
  expect(f.now(old)).toBe('unread');
  expect(await f.find(old)).toBe(named('a'));
  expect(f.now(old)).toBe(named('a'));
  expect(await f.find({ ...old, id: 'other' })).toBe('gone');
  expect(await f.find({ ...old, id: 'other', version: '4.0.0' })).toBe('gone');
  expect(await f.find({ ...old, version: null })).toBeNull();
});

test('a page that is older than the site does not say that the files are gone', async () => {
  const f = finder(undefined, true);
  const noted = { id: 'x', version: '5.2.0', recipe: 'd'.repeat(12) };
  expect(await f.find(noted)).toBe('later');
  expect(await f.find({ ...noted, recipe: null })).toBe('later');
  expect(await f.find({ ...noted, recipe: 'a'.repeat(12) })).toBe(named('a'));
  const text = diskText(printer('x', '5.2.0', 'later'));
  expect(text).toContain('Reload the page.');
  expect(text).not.toContain('delete');
});

test('a printer whose note is damaged is known by its disk, and counts as an own image only when no pack fits', async () => {
  const f = finder();
  const disk = { ...printer(`id-${'a'.repeat(12)}`, null, null), unnoted: true as const };
  expect(f.now(disk)).toBe('unread');
  expect(withBase(disk, await f.find(disk))).toMatchObject({ version: '5.2.0', base: named('a') });
  expect(f.now(disk)).toBe(named('a'));
  expect(withBase(disk, await f.find({ ...disk, id: 'other' }))).toMatchObject({ version: null, base: null });
});

test('a recipe that does not come says nothing about the printer, and is asked for again', async () => {
  let down = true;
  const f = finder(async (p) => {
    if (down && p.name === 'a'.repeat(12)) throw new Error('HTTP 503');
    return `id-${p.name}`;
  });
  const old = { id: `id-${'a'.repeat(12)}`, version: '5.2.0', recipe: null };
  expect(await f.find(old)).toBe('unread');
  // One that the others tell needs no more.
  expect(await f.find({ ...old, id: `id-${'c'.repeat(12)}` })).toBe(named('c'));
  down = false;
  expect(await f.find(old)).toBe(named('a'));
});

test('the printer to go on with is the one used last that this page can start', () => {
  const all = [printer('a', '5.1.9', named('b'), 10), printer('b', '5.2.0', named('a'), 30), printer('c', '5.2.0', 'gone', 90), printer('d', null, null, 20), printer('e', '5.2.0', 'unread', 95)];
  expect(lastUsed(all)?.id).toBe('b');
  expect(lastUsed(all, '5.1.9')?.id).toBe('a');
  expect(lastUsed([all[0]!, all[3]!])?.id).toBe('d');
  expect(lastUsed([all[2]!])).toBeNull();
});

test('two printers with one firmware are told apart, and a new one is never made without a word', () => {
  const [older, newer] = [printer('a', '5.2.0', named('a')), printer('c', '5.2.0', named('c'))];
  expect(diskText(older)).toContain('earlier release of this page (r2)');
  expect(diskText(older)).toContain('in the present emulator');
  expect(diskText(newer)).not.toContain('earlier release');
  expect(aboutStart('5.2.0', [])).toBeNull();
  expect(aboutStart('5.2.0', [older])).toMatch(/^This starts a new printer\. The one that you have stays/);
  expect(aboutStart('5.2.0', [older, newer])).toContain('goes on with its disk');
});

test('a printer without its files is kept, and the page says why it cannot start', () => {
  expect(diskText(printer('x', '5.2.0', 'gone'))).toMatch(/cannot start: .* no longer here.* stays in this browser until you delete it/);
  expect(doneText(printer('x', '5.2.0', 'gone'))).toBe('The printer with firmware 5.2.0 is deleted.');
});

test('a printer that only a newer page can start is not started, replaced or offered, and can be deleted', () => {
  const at = (base: Base) => withBase({ ...printer('x', '5.2.0', null, 99), newer: true }, base);
  for (const base of [named('c'), named('a'), 'unread', 'gone', null] as const) {
    const p = at(base);
    expect(p.base).toBe('newer');
    expect(lastUsed([p])).toBeNull();
    expect(diskText(p)).toMatch(/cannot start: it was made with a newer version of this page\. .* stays as it is in this browser until you delete it/);
    expect(doneText(p)).toBe('The printer with firmware 5.2.0 is deleted.');
    expect(aboutStart('5.2.0', [p])).toContain('none takes its place before you delete it');
  }
  const other = printer('c', '5.2.0', named('c'));
  expect(lastUsed([at(named('a')), other])).toBe(other);
  expect(aboutStart('5.2.0', [at(named('a')), other])).toContain('goes on with its disk');
});
