// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, test } from 'bun:test';
import { readFat32 } from './fat32';
import { listOf, StickStore, type StickPlace } from './stick-store';
import { STICK_BYTES, StickError, type StickFile } from './usb-stick';

class Place implements StickPlace {
  plugged = false;
  text: string | null = null;
  readonly files = new Map<number, Blob>();
  room = Infinity;
  indexFails = false;
  async index() { return this.text; }
  async setIndex(text: string) {
    if (this.indexFails) throw new DOMException('full', 'QuotaExceededError');
    this.text = text;
  }
  async get(id: number) { return this.files.get(id)!; }
  async put(id: number, data: Blob) {
    const used = [...this.files.values()].reduce((n, b) => n + b.size, 0);
    if (used + data.size > this.room) throw new DOMException('full', 'QuotaExceededError');
    const copy = new Blob([await data.arrayBuffer()]);
    this.files.set(id, copy);
    return copy;
  }
  async ids() { return [...this.files.keys()]; }
  async remove(id: number) { this.files.delete(id); }
}
const file = (name: string, text = name): StickFile => ({ name, data: new Blob([text]), modified: new Date(2026, 11, 1) });
const paths = (s: StickStore) => s.entries.map((e) => e.path).sort();
/** As the printer sees it. */
async function onStick(s: StickStore): Promise<Record<string, string | null>> {
  const { blob, size } = s.usb();
  const v = await readFat32(async (at, n) => {
    const out = new Uint8Array(n);
    out.set(new Uint8Array(await blob.slice(at, at + n).arrayBuffer()));
    return out;
  }, size);
  const all: Record<string, string | null> = {};
  for (const e of v.entries) {
    let text = '';
    if (!e.folder) await v.read(e, (d) => { text += new TextDecoder().decode(d); });
    all[e.path] = e.folder ? null : text;
  }
  return all;
}

describe('the stick of a browser', () => {
  test('files come, change and go, and the next visit finds them', async () => {
    const place = new Place();
    const s = await StickStore.from(place);
    expect(await onStick(s)).toEqual({});
    expect(await s.add([file('a.gcode'), file('box/b.gx'), file('box/in/c.gx')])).toEqual(['a.gcode', 'box/b.gx', 'box/in/c.gx']);
    await s.add([file('A.GCODE', 'new')]);
    await s.add([file('d?.gx')], 'BOX');
    expect(await s.makeFolder('empty')).toBe('empty');
    expect(await s.rename('box', 'crate')).toBe('crate');
    await s.remove(['crate/in']);
    s.setPlugged(true);
    const want = { 'A.GCODE': 'new', crate: null, 'crate/b.gx': 'box/b.gx', 'crate/d_.gx': 'd?.gx', empty: null };
    expect(await onStick(s)).toEqual(want);
    expect(listOf(s.entries, '').map((e) => e.path)).toEqual(['crate', 'empty', 'A.GCODE']);
    const again = await StickStore.from(place);
    expect([again.plugged, again.stored]).toEqual([true, s.stored]);
    expect(await onStick(again)).toEqual(want);
    // Nothing of what was replaced or deleted is left.
    expect(place.files.size).toBe(3);
    await again.empty();
    expect([paths(again), place.files.size]).toEqual([[], 0]);
  });

  test('names that are there already', async () => {
    const s = new StickStore(null, 'x');
    await s.add([file('a'), file('b/c')]);
    for (const wrong of [() => s.add([file('b')]), () => s.add([file('A/x')]), () => s.makeFolder('B'), () => s.rename('a', 'B'), () => s.rename('a', 'x/y'), () => s.makeFolder(' '), () => s.rename('none', 'x')]) {
      expect(wrong()).rejects.toThrow(StickError);
    }
    await s.rename('a', 'A');
    expect(paths(s)).toEqual(['A', 'b', 'b/c']);
  });

  test('a full browser leaves the stick as it was', async () => {
    const place = new Place();
    const s = await StickStore.from(place);
    await s.add([file('a', '12345')]);
    const text = place.text;
    place.room = 12;
    await expect(s.add([file('b', '123'), file('c', '123456')])).rejects.toThrow('no room');
    expect([paths(s), place.files.size, place.text]).toEqual([['a'], 1, text]);
    place.room = Infinity;
    place.indexFails = true;
    await expect(s.add([file('d')])).rejects.toThrow('no room');
    expect([paths(s), place.files.size, place.text]).toEqual([['a'], 1, text]);
    // Later changes work again.
    place.indexFails = false;
    await s.add([file('e')]);
    expect(paths(await StickStore.from(place))).toEqual(['a', 'e']);
  });

  test('too much for the stick is refused before anything is stored', async () => {
    const place = new Place();
    const s = await StickStore.from(place);
    const big = { size: 3e9 } as Blob;
    expect(s.add(['1', '2', '3'].map((name) => ({ name, data: big })))).rejects.toThrow('do not fit');
    await expect(s.add([{ name: 'x', data: { size: 5e9 } as Blob }])).rejects.toThrow(StickError);
    expect(place.files.size).toBe(0);
    expect(s.free).toBeGreaterThan(7.9e9);
    expect(s.size).toBe(STICK_BYTES);
  });

  test('an image stands in place of the files and gives them back', async () => {
    const place = new Place();
    const s = await StickStore.from(place);
    await s.add([file('a')]);
    expect(s.setImage({ name: 'odd.img', data: new Blob(['x']) })).rejects.toThrow('raw image');
    await s.setImage({ name: 'my.img', data: new Blob([new Uint8Array(1024)]) });
    const again = await StickStore.from(place);
    expect([again.image, again.usb().size, again.free]).toEqual([{ name: 'my.img', size: 1024 }, 1024, null]);
    await again.setImage(null);
    expect([again.image, await onStick(again), place.files.size]).toEqual([null, { a: 'a' }, 1]);
  });

  test('a damaged store loses only what is damaged', async () => {
    const place = new Place();
    const s = await StickStore.from(place);
    await s.add([file('a'), file('b', 'long')]);
    place.files.set([...place.files].find(([, b]) => b.size === 4)![0], new Blob(['x']));
    expect(paths(await StickStore.from(place))).toEqual(['a']);
    for (const text of ['', '{}', 'null', '{"entries":[1,null,{"path":3}],"whole":7}']) {
      const p = new Place();
      p.text = text;
      expect(paths(await StickStore.from(p))).toEqual([]);
    }
  });
});
