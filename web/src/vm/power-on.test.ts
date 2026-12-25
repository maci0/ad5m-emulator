// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import list from '../disk/published-packs.json';
import { machineDirs, pinsOf, type PublishedPacks } from '../disk/published';
import { commandInput } from '../twin/command-ring';
import type { SharedMachine } from '../twin/share-link';
import { findRun } from '../ui/share';
import { ad5mMachine } from './ad5m';
import { cpuSpeedOf, emmcOf, noteOf, type PowerOn, powerOnOf, startFor, timedOf } from './power-on';
import { noteText, readNote } from './state-store';

const SEED = '00112233445566778899aabbccddeeff'.repeat(2);
const OTHER = 'ab'.repeat(32);
const make = () => SEED;

test('a new start: boot loader if the disk has one, a seed if its base system reads it, the mode of the emulator', () => {
  const disk = { boot0: true, takes: true, kept: null };
  expect(startFor({ ...disk, emmc: 'hs200' }, make)).toEqual({ direct: false, seed: SEED, emmc: 'hs200' });
  expect(startFor(disk, make)).toEqual({ direct: false, seed: SEED });
  // A kept printer has the seed that it wrote, and its own eMMC: none in v1.0.0. It loses the mode only where the emulator lacks it.
  expect(startFor({ ...disk, kept: {}, emmc: 'hs200' }, make)).toEqual({ direct: false });
  expect(startFor({ ...disk, kept: { emmc: 'hs200' }, emmc: 'hs200' }, make)).toEqual({ direct: false, emmc: 'hs200' });
  expect(startFor({ ...disk, kept: { emmc: 'hs200' } }, make)).toEqual({ direct: false });
  expect(startFor({ ...disk, takes: false }, make)).toEqual({ direct: false });
  // A direct machine has no seed.
  expect(startFor({ ...disk, boot0: false }, make)).toEqual({ direct: true });
  expect(startFor({ ...disk, boot0: false, emmc: 'hs200' }, make)).toEqual({ direct: true, emmc: 'hs200' });
  // The transfer times belong to the emulator, not to the chip: a kept printer has them from its next start on.
  expect(startFor({ ...disk, timed: true }, make)).toEqual({ direct: false, seed: SEED, timed: true });
  expect(startFor({ ...disk, kept: {}, emmc: 'hs200', timed: true }, make)).toEqual({ direct: false, timed: true });
  expect(startFor({ ...disk, timed: true, cpuSpeed: true }, make)).toEqual({ direct: false, seed: SEED, timed: true, cpuSpeed: true });
  expect(startFor({ ...disk, kept: {}, emmc: 'hs200', timed: true, cpuSpeed: true }, make)).toEqual({ direct: false, timed: true, cpuSpeed: true });
  // In the emulator of an earlier release: as v1.0.0.
  expect(startFor({ ...disk, earlier: true }, make)).toEqual({ direct: true });
});

test('a link and a saved machine start as they did, whatever is offered now', () => {
  const now = { boot0: true, takes: true, kept: null, emmc: 'hs200' as const, timed: true as const, cpuSpeed: true as const };
  const all: PowerOn[] = [{ direct: true }, { direct: false }, { direct: false, seed: OTHER }, { direct: true, emmc: 'hs200' }, { direct: false, seed: OTHER, emmc: 'hs200' }, { direct: false, seed: OTHER, emmc: 'hs200', timed: true }, { direct: false, seed: OTHER, emmc: 'hs200', timed: true, cpuSpeed: true }];
  for (const p of all) {
    expect(startFor({ ...now, repeat: p }, make)).toEqual(p);
    expect(startFor({ ...now, saved: noteOf(p), earlier: true }, make)).toEqual(p);
  }
  // The note of v1.0.0 says nothing.
  expect(startFor({ ...now, saved: {} }, make)).toEqual({ direct: true });
  // Its guest can have written over boot0 since power on.
  expect(startFor({ ...now, boot0: false, saved: { direct: false } }, make)).toEqual({ direct: false });
  expect(() => startFor({ ...now, boot0: false, repeat: { direct: false } }, make)).toThrow('no boot loader');
  for (const from of [{ repeat: { direct: true, emmc: 'hs200' as const } }, { saved: { emmc: 'hs200' as const } }]) {
    expect(() => startFor({ ...now, emmc: undefined, ...from }, make)).toThrow('does not have the eMMC mode');
  }
  for (const from of [{ repeat: { direct: true, timed: true as const } }, { saved: { timed: true as const } }]) {
    expect(() => startFor({ ...now, timed: undefined, ...from }, make)).toThrow('does not have the transfer times');
  }
  for (const from of [{ repeat: { direct: true, cpuSpeed: true as const } }, { saved: { cpuSpeed: true as const } }]) {
    expect(() => startFor({ ...now, cpuSpeed: undefined, ...from }, make)).toThrow('does not have the processor speed');
  }
  for (const from of [{ repeat: { direct: false, seed: OTHER } }, { saved: { direct: false, seed: OTHER } }]) {
    expect(() => startFor({ ...now, takes: false, ...from }, make)).toThrow(/^(?!.*abab).*does not belong/);
  }
});

test('only a machine with the mode has the argument', async () => {
  const b = new Uint8Array(1);
  const argsOf = async (emmc?: 'hs200') => (await ad5mMachine({ disk: { kind: 'blob', blob: new Blob() }, startTime: new Date(0), emmc,
    boot: { kernel: b, dtb: b, logo: null, controllers: null, forgeX: null, software: null, startedOnce: false, boot0: true } })).args;
  const [without, with_] = [await argsOf(), await argsOf('hs200')];
  expect([without[1], with_[1]]).toEqual(['ad5m', 'ad5m,emmc=hs200']);
  expect(without.toSpliced(1, 1)).toEqual(with_.toSpliced(1, 1));
});

test('only a machine with the transfer times has their arguments, both together', async () => {
  const b = new Uint8Array(1);
  const argsOf = async (timed?: true) => (await ad5mMachine({ disk: { kind: 'blob', blob: new Blob() }, startTime: new Date(0), timed,
    boot: { kernel: b, dtb: b, logo: null, controllers: null, forgeX: null, software: null, startedOnce: false, boot0: true } })).args;
  const [without, with_] = [await argsOf(), await argsOf(true)];
  const at = with_.indexOf('t113-smhc.timing=on') - 1;
  expect(with_.slice(at, at + 4)).toEqual(['-global', 't113-smhc.timing=on', '-global', 't113-ths.heat=on']);
  expect(with_.toSpliced(at, 4)).toEqual([...without]);
});

test('only a machine with the processor speed has the argument', async () => {
  const b = new Uint8Array(1);
  const argsOf = async (cpuSpeed?: true) => (await ad5mMachine({ disk: { kind: 'blob', blob: new Blob() }, startTime: new Date(0), cpuSpeed,
    boot: { kernel: b, dtb: b, logo: null, controllers: null, forgeX: null, software: null, startedOnce: false, boot0: true } })).args;
  const [without, with_] = [await argsOf(), await argsOf(true)];
  expect([without[1], with_[1]]).toEqual(['ad5m', 'ad5m,cpu-speed=on']);
  expect(without.toSpliced(1, 1)).toEqual(with_.toSpliced(1, 1));
});

test('the entry of a release has the transfer times, or none', () => {
  expect(timedOf({ timed: true })).toBe(true);
  for (const none of [null, undefined, {}]) expect(timedOf(none)).toBeUndefined();
  for (const timed of [false, null, 1, 'on']) expect(() => timedOf({ timed })).toThrow('unknown value');
});

test('the entry of a release has the processor speed, or none', () => {
  expect(cpuSpeedOf({ cpuSpeed: true })).toBe(true);
  for (const none of [null, undefined, {}]) expect(cpuSpeedOf(none)).toBeUndefined();
  for (const cpuSpeed of [false, null, 1, 'on']) expect(() => cpuSpeedOf({ cpuSpeed })).toThrow('unknown value');
});

test('the entry of a release names the mode, or none', () => {
  expect(emmcOf({ emmc: 'hs200' })).toBe('hs200');
  for (const none of [null, undefined, {}]) expect(emmcOf(none)).toBeUndefined();
  for (const emmc of ['', 'HS200', 'hs400', 'hs200,idle-skip=off', true, null, 1]) expect(() => emmcOf({ emmc })).toThrow('unknown mode');
});

test('no release up to machine-4 has the mode', () => {
  const releases = [list, ...list.earlier] as PublishedPacks[];
  const old = releases.filter((r) => /^machine-[1-4]$/.test(r.release ?? ''));
  expect(old.length).toBeGreaterThan(2);
  for (const { qemu } of old) expect([emmcOf(qemu), timedOf(qemu), cpuSpeedOf(qemu)]).toEqual([undefined, undefined, undefined]);
});

test('a link with the mode opens only where its emulator has it', async () => {
  const plain: SharedMachine = {
    machine: '9012946498d2', recipe: '0123456789ab', version: '5.2.0', startTime: 1_790_000_000_000, filament: '#ff7a1a', direct: false,
    inputs: [{ ...commandInput({ op: 'touch', x: 1, y: 2, down: true }), at: 5_000_000n }], until: 50_000_000n, digest: 'ab'.repeat(32),
  };
  const fast = { ...plain, emmc: 'hs200' as const };
  const dir = (await machineDirs())[0]!;
  const machine = /machine-([0-9a-f]{12})/.exec(dir)![1]!;
  const all = async () => true;
  const has = emmcOf(await pinsOf(dir)) !== undefined;
  expect('refused' in await findRun({ ...fast, machine }, 'other', dir, all)).toBe(!has);
  const timed = timedOf(await pinsOf(dir)) !== undefined;
  expect('refused' in await findRun({ ...plain, machine, timed: true }, 'other', dir, all)).toBe(!timed);
  const cpuSpeed = cpuSpeedOf(await pinsOf(dir)) !== undefined;
  expect('refused' in await findRun({ ...plain, machine, cpuSpeed: true }, 'other', dir, all)).toBe(!cpuSpeed);
  // An emulator that no release lists.
  for (const m of [fast, { ...plain, timed: true as const }, { ...plain, cpuSpeed: true as const }])
    expect(await findRun(m, 'other', '/', all)).toHaveProperty('refused', expect.stringContaining('newer version of the page'));
  expect(await findRun({ ...plain, machine }, 'other', dir, all)).toHaveProperty('run');
});

test('the note of a saved machine has the facts, and none for a start as in v1.0.0', () => {
  const note = { startTime: 5, disk: null, history: 'disk' as const };
  expect(noteText({ ...note, ...noteOf({ direct: true }) })).toBe('{"startTime":5,"disk":null,"history":"disk"}');
  expect(powerOnOf(readNote('{"startTime":5,"disk":null,"history":"disk"}')!)).toEqual({ direct: true });
  const all: PowerOn[] = [{ direct: false }, { direct: false, seed: SEED }, { direct: true, emmc: 'hs200' }, { direct: false, seed: SEED, emmc: 'hs200' }, { direct: true, timed: true }, { direct: true, cpuSpeed: true }];
  for (const p of all) {
    const read = readNote(noteText({ ...note, ...noteOf(p) }))!;
    expect(powerOnOf(read)).toEqual(p);
    expect(read.foreign).toBeUndefined();
  }
});

test('a note with an unknown field or value is there, and marked as one that cannot go on', () => {
  const note = { startTime: 5, disk: { id: 'a', moment: { at: 1, sum: 2 } }, history: 'disk' };
  for (const more of [{ cpu: 'fast' }, { foreign: false }, { emmc: 'hs400' }, { emmc: null }, { timed: false }, { timed: 'on' }, { cpuSpeed: false }, { cpuSpeed: 'on' }, { direct: 1 }, { direct: false, seed: 'x' }, { seed: SEED }]) {
    const read = readNote(JSON.stringify({ ...note, ...more }));
    // Its disk stays held for it.
    expect(read).toMatchObject({ disk: note.disk, foreign: true });
    expect(read?.seed).toBeUndefined();
  }
});
