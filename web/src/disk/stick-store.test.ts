// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, test } from 'bun:test';
import { readFat32 } from './fat32';
import { listOf, StickStore, type StickPlace } from './stick-store';
import { buildUsbStick, MAX_STICK, STICK_BYTES, StickError, type StickFile } from './usb-stick';

class Place implements StickPlace {
  plugged = false;
  lent: string | null = null;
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
  test('a file replaces only one of the same name', async () => {
    const s = await StickStore.from(new Place());
    await s.add([file('Straße.gcode'), file('kapı.gcode')]);
    await s.add([file('Strasse.gcode'), file('kapi.gcode'), file('STRAßE.gcode', 'new')]);
    expect(await onStick(s)).toEqual({ 'Strasse.gcode': 'Strasse.gcode', 'STRAßE.gcode': 'new', 'kapi.gcode': 'kapi.gcode', 'kapı.gcode': 'kapı.gcode' });
  });

  test('one that never had a file is still in at the next visit, which gets what the printer wrote to it', async () => {
    const place = new Place();
    const s = await StickStore.from(place);
    s.setPlugged(true);
    s.lend('a');
    const again = await StickStore.from(place);
    expect([again.plugged, again.lent, again.entries]).toEqual([true, 'a', []]);
  });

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

  test('a stick that was stored with a too full folder can be emptied step by step', async () => {
    const place = new Place();
    // Four entries of 32 bytes for each name: 16,384 names are 2 MiB.
    const names = Array.from({ length: 16_390 }, (_, i) => `a name of three entries ${String(i).padStart(5, '0')}`);
    names.forEach((_, i) => place.files.set(i + 1, new Blob(['x'])));
    place.text = JSON.stringify({ whole: null, entries: names.map((path, i) => ({ path, folder: false, size: 1, modified: 0, id: i + 1 })) });
    const s = await StickStore.from(place);
    expect([s.entries.length, s.free]).toEqual([names.length, 0]);
    expect(() => s.usb()).toThrow('Too many files for one folder');
    await expect(s.add([file('b')])).rejects.toThrow('Too many files for one folder');
    await s.remove([names[0]!.toUpperCase()]);
    expect([s.entries.length, s.free, place.files.size]).toEqual([names.length - 1, 0, names.length - 1]);
    await s.remove(names.slice(0, 16_000));
    expect((await StickStore.from(place)).entries.length).toBe(390);
    expect(s.free).toBeGreaterThan(7.9e9);
  });

  test('more files than the page reads again are not taken, and those of a full stick are all read again', async () => {
    const place = new Place();
    /** In folders of 1000, of which each is an entry too. */
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ path: i % 1000 === 0 ? `d${i / 1000}` : `d${Math.floor(i / 1000)}/${i}`, folder: i % 1000 === 0, size: 0, modified: 1.79e12, id: i + 1 }));
    // Without files in the place: only their names matter here.
    const store = (n: number) => { place.text = JSON.stringify({ whole: null, entries: many(n) }); return StickStore.from(place); };
    place.get = async () => new Blob();
    place.ids = async () => Array.from({ length: MAX_STICK + 1000 }, (_, i) => i + 1);
    const full = await store(MAX_STICK);
    await expect(full.add([file('one more')])).rejects.toThrow('takes 20,000 files and folders');
    await expect(full.makeFolder('one more')).rejects.toThrow('Too many files');
    expect(full.entries.length).toBe(MAX_STICK);

    // One from before the limit, from which the printer has deleted a file.
    const old = await store(MAX_STICK + 1000);
    const { blob, size } = buildUsbStick(old.entries.filter((e) => !e.folder && e.path !== 'd0/1').map((e) => ({ name: e.path, data: new Blob(), modified: new Date(e.modified) })), new Date(), { bytes: STICK_BYTES });
    const volume = await readFat32(async (at, n) => new Uint8Array(await blob.slice(at, at + n).arrayBuffer()), size);
    expect(await old.take(volume)).toEqual({ written: [], deleted: ['d0/1'], unread: [] });
    await old.remove(['d0/2']);
    expect(old.entries.length).toBe(MAX_STICK + 998);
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

  test('a file that cannot be stored is told apart: moved by the visitor, no room, or the store deleted', async () => {
    const place = new Place();
    const s = await StickStore.from(place);
    await s.add([file('a')]);
    let error = 'NotReadableError';
    place.put = async () => { throw new DOMException('typically due to permission problems', error); };
    await expect(s.add([file('b')])).rejects.toThrow('no room');
    const gone = Object.assign(new Blob(['x']), { slice: () => ({ arrayBuffer: () => Promise.reject(new DOMException('', 'NotReadableError')) }) });
    await expect(s.add([{ name: 'c.gcode', data: gone as unknown as Blob }])).rejects.toThrow('c.gcode can no longer be read');
    error = 'NotFoundError';
    await expect(s.add([file('b')])).rejects.toThrow('Reload the page');
    expect(paths(s)).toEqual(['a']);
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

describe('what the printer has written', () => {
  const none = { written: [], deleted: [], unread: [] };
  /** The stick with these files, as `store` reads it. `spoil` alters the image. */
  async function used(files: StickFile[], folders: string[] = [], spoil?: (image: Uint8Array) => void) {
    const { blob } = buildUsbStick(files, new Date(), { bytes: STICK_BYTES, folders });
    const image = new Uint8Array(await blob.arrayBuffer());
    spoil?.(image);
    return readFat32(async (at, n) => {
      const out = new Uint8Array(n);
      out.set(image.subarray(at, at + n));
      return out;
    }, STICK_BYTES);
  }

  test('comes into the browser: new, changed, deleted; the rest is not touched', async () => {
    const place = new Place();
    const s = await StickStore.from(place);
    const [same, odd] = [file('same.gcode'), { ...file('odd.gx'), modified: new Date(2026, 11, 1, 10, 0, 7, 900) }];
    await s.add([same, odd, file('log.txt', 'old'), file('gone.gcode'), file('dir/a.gx')]);
    await s.makeFolder('empty');
    s.lend('a');
    const ids = [...place.files.keys()];
    const now = { ...file('log.txt', 'old and new'), modified: new Date(2026, 11, 2) };
    expect(await s.take(await used([same, odd, now, file('dir/a.gx'), file('new/deep/b.log', 'deep')], ['empty']))).toEqual({ written: ['log.txt', 'new', 'new/deep', 'new/deep/b.log'], deleted: ['gone.gcode'], unread: [] });
    expect(await onStick(s)).toEqual({ 'same.gcode': 'same.gcode', 'odd.gx': 'odd.gx', 'log.txt': 'old and new', dir: null, 'dir/a.gx': 'dir/a.gx', empty: null, new: null, 'new/deep': null, 'new/deep/b.log': 'deep' });
    expect([...place.files.keys()].filter((id) => ids.includes(id)).length).toBe(3);
    expect(place.lent).toBeNull();
    expect(paths(await StickStore.from(place))).toEqual(paths(s));
  });

  test('is nothing after mere reading, and the copy keeps its name', async () => {
    const place = new Place();
    const s = await StickStore.from(place);
    await s.add([file('a.gcode'), { name: 'old.gx', data: new Blob(['x']), modified: new Date(0) }]);
    s.lend('a');
    const { text } = place;
    expect(await s.take(await used([file('a.gcode'), { name: 'old.gx', data: new Blob(['x']), modified: new Date(0) }]))).toEqual(none);
    expect([place.text, place.lent]).toEqual([text, 'a']);
    await s.makeFolder('x');
    expect([place.lent, (await StickStore.from(place)).lent]).toEqual([null, null]);
  });

  test('of a damaged stick only what is whole, and nothing is deleted', async () => {
    const s = await StickStore.from(new Place());
    await s.add([file('a.gcode', 'first'), file('b.gcode')]);
    const long = { ...file('a.gcode', 'z'.repeat(20_000)), modified: new Date(2026, 11, 3) };
    // The chain of a.gcode ends after its first cluster.
    const cut = await used([long, file('c.log')], [], (image) => {
      const v = new DataView(image.buffer);
      const start = v.getUint32(446 + 8, true) * 512;
      const table = start + v.getUint16(start + 14, true) * 512;
      const at = Buffer.from(image.buffer).toString('latin1').search(/A.{7}GCO/s);
      v.setUint32(table + v.getUint16(at + 26, true) * 4, 0x0fffffff, true);
    });
    expect(await s.take(cut)).toEqual({ written: ['c.log'], deleted: [], unread: ['a.gcode'] });
    expect(await onStick(s)).toEqual({ 'a.gcode': 'first', 'b.gcode': 'b.gcode', 'c.log': 'c.log' });
  });

  test('without room in the browser leaves the files as they were', async () => {
    const place = new Place();
    const s = await StickStore.from(place);
    await s.add([file('a.gcode')]);
    place.room = 20;
    expect(s.take(await used([file('big.log', 'z'.repeat(100))]))).rejects.toThrow('no room');
    await s.makeFolder('x');
    expect(paths(s)).toEqual(['a.gcode', 'x']);
  });

  test('entries that name more than a stick holds are not read', async () => {
    const s = await StickStore.from(new Place());
    let read = 0;
    const entry = (n: number) => ({ path: `${n}.bin`, folder: false, size: 4e9, modified: new Date() });
    const changed = await s.take({ entries: [1, 2, 3, 4].map(entry), damaged: [], read: async () => { read++; } });
    expect([read, changed.unread]).toEqual([2, ['3.bin', '4.bin']]);
  });
});
