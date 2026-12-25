// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { knownPacks, machineDirs, machineIn, type PublishedPacks, type Successor, successorOf } from '../disk/published';
import list from '../disk/published-packs.json';
import { type About, noteText, readNote, StateFull, stateKey, StorageRefused } from '../vm/state-store';
import { StickIn } from '../vm/machine';
import { emulatorOf, notSaved, pageStore, readSaved, replacesText } from './saved';

const store = (text: string | null) => ({ getItem: () => text, setItem: () => {}, removeItem: () => {} });
const SAVED: About = { version: '5.2.0', at: 1_000, own: 90.5, build: 'b1', recipe: 'a1c63b1568eb' };

test('a remembered machine is read back', () => {
  expect(readSaved(store(JSON.stringify(SAVED)))).toEqual(SAVED);
  expect(readSaved(store(JSON.stringify({ ...SAVED, version: null })))?.version).toBeNull();
});

test('the version that an update has installed is kept with it, and nothing else in its place', () => {
  const updated = { ...SAVED, version: '5.1.9', software: '5.2.0' };
  expect(readSaved(store(JSON.stringify(updated)))).toEqual(updated);
  expect(replacesText(updated)).toContain('a printer with firmware 5.2.0 (delivered with 5.1.9), 1:30 after');
  for (const software of [null, 5, '<b>5</b>']) expect(readSaved(store(JSON.stringify({ ...SAVED, software })))).toEqual(SAVED);
});

test('one that an earlier version of this page saved has no recipe', () => {
  const { recipe: _, ...old } = SAVED;
  expect(readSaved(store(JSON.stringify({ ...old, bytes: 6e7 })))).toEqual({ ...SAVED, recipe: null });
});

test('the note of a state carries what the page tells of it, and one of an earlier version does without', () => {
  const note = { startTime: 5, disk: null, history: [], about: SAVED };
  expect(readNote(noteText(note))).toEqual(note);
  expect(readNote('{"startTime":5,"disk":null,"history":[]}')).toEqual({ startTime: 5, disk: null, history: [] });
  // The machine goes on without its words.
  expect(readNote('{"startTime":5,"disk":null,"history":[],"about":{"version":7}}')).toEqual({ startTime: 5, disk: null, history: [] });
});

test('the emulator that saved a machine is found by its build among all that the site has', async () => {
  const dirs = await machineDirs();
  expect(dirs[0]).toMatch(/^machine-[0-9a-f]{12}\/$/);
  expect(await emulatorOf(await stateKey(`${dirs[0]}qemu-system-arm.js`, []))).toBe(dirs[0]!);
  expect(await emulatorOf('0'.repeat(24))).toBeNull();
  expect(knownPacks().filter((p) => p.offered).length).toBeGreaterThan(0);
});

test('nothing is offered for a missing or damaged note', () => {
  for (const text of [null, '', '{', 'null', '7', '{}', '{"version":"5.2.0"}', JSON.stringify({ ...SAVED, at: 'now' }), JSON.stringify({ ...SAVED, version: 5 }), JSON.stringify({ ...SAVED, build: undefined })]) {
    expect(readSaved(store(text))).toBeNull();
  }
  expect(readSaved({ ...store(null), getItem: () => { throw new Error('SecurityError'); } })).toBeNull();
});

test('a window that stores nothing is named in plain words, other reasons stay', () => {
  const text = notSaved(new StorageRefused(new DOMException('The operation failed for an unknown transient reason', 'UnknownError')));
  expect(text).toBe('The printer was not saved, but it goes on running. This browser window does not let the page store anything. A normal window does.');
  expect(notSaved(new Error('Take the USB stick out'))).toBe('The printer was not saved: Take the USB stick out.');
});

test('a full browser says what became of the machine that was saved before', () => {
  expect(notSaved(new StateFull(true))).toBe('The printer was not saved, but it goes on running. This browser has no room for it. The state that you saved before is still there. Make room, for example by deleting files on this computer, and try again.');
  // Forge-X loses its print without the stick.
  expect(notSaved(new StickIn(), true)).toContain('wait for the end of the print');
  expect(notSaved(new StickIn())).toBe('The printer was not saved: Take the USB stick out before you save the printer.');
  expect(notSaved(new StateFull(false))).not.toContain('before');
});

test('the visitor reads which saved machine the next one replaces', () => {
  expect(replacesText({ ...SAVED, at: new Date(2026, 0, 2, 3, 4).getTime() })).toBe(' A new save replaces the one of 2\u00a0January 2026 at 03:04: a printer with firmware 5.2.0, 1:30 after its power came on.');
});

test('a browser that does not hand out its storage has no saved machine', () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new DOMException('denied', 'SecurityError'); } });
  try {
    expect(readSaved()).toBeNull();
    expect(() => pageStore().setItem('a', 'b')).toThrow(StorageRefused);
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('an emulator has a successor only if the list declares one that the site has, and the last of a row counts', async () => {
  const dirs = await machineDirs();
  const [a, b, c] = dirs.map((d) => machineIn(d)!) as [string, string, string];
  const next = async (dir: string, ...successors: Successor[]) => await successorOf(dir, { ...list, successors } as PublishedPacks);
  expect(await next(dirs[1]!)).toBeNull();
  expect(await next(dirs[1]!, { from: b, to: a })).toBe(dirs[0]!);
  expect(await next(`https://x.example/p/${dirs[1]!}`, { from: b, to: a })).toBe(dirs[0]!);
  expect(await next(dirs[2]!, { from: b, to: a })).toBeNull();
  expect(await next(dirs[2]!, { from: c, to: b }, { from: b, to: a })).toBe(dirs[0]!);
  // One that is not here ends the row before it.
  expect(await next(dirs[2]!, { from: c, to: b }, { from: b, to: '0'.repeat(12) })).toBe(dirs[1]!);
  expect(await next(dirs[2]!, { from: c, to: '0'.repeat(12) })).toBeNull();
  // Without an end it tells none.
  expect(await next(dirs[2]!, { from: c, to: b }, { from: b, to: c })).toBeNull();
  expect(await next(dirs[2]!, { from: c, to: c })).toBeNull();
  expect(await next('/qemu/', { from: b, to: a })).toBeNull();
});
