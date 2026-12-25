// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import { machineDirs, machineIn, offeredRecipe, PUBLIC_PAGE, type PublishedPacks } from '../disk/published';
import list from '../disk/published-packs.json';
import type { Input } from '../twin/command-ring';
import { commandInput } from '../twin/command-ring';
import type { SharedMachine } from '../twin/share-link';
import type { Obstacle } from '../twin/wasm-backend';
import type { Progress, Repeat, Run } from './machine';
import { findRun, has, machineName, noLink, pageOf, runText } from './share';

const touch: Input = { ...commandInput({ op: 'touch', x: 1, y: 2, down: true }), at: 5_000_000n };
const machine = (history: readonly Input[] | Obstacle, own = false, repeat: Repeat | null = null, time = 60) =>
  ({ own, repeat: () => repeat, run: { history: () => history } as Run,
    progress: () => ({ own: { time, speed: 1 } }) as Progress });

describe('share', () => {
  test('says why a machine has no link', () => {
    expect(noLink(machine([touch]))).toBeNull();
    expect(noLink(machine([touch], false, { at: 9, until: 9, same: false }))).toBeNull();
    expect(noLink(machine([touch], false, { at: 3, until: 9, same: null }))).toContain('another link');
    expect(noLink(machine([touch], true))).toContain('own image');
    expect(noLink(machine('disk'))).toContain('factory state');
    expect(noLink(machine('stick'))).toContain('USB stick');
    expect(noLink(machine('restart'))).toContain('restarted');
    expect(noLink(machine('camera'))).toContain('has read the chamber camera');
    expect(noLink(machine([touch], false, null, 86_401))).toContain('more than a day');
    expect(noLink(machine(Array.from({ length: 100_001 }, () => touch)))).toContain('100,000 inputs');
    expect(noLink(machine([{ at: 0n, op: 99, words: [] }]))).not.toBeNull();
  });

  test('knows the emulator by its directory, else by its content', async () => {
    const build = async () => 'abcdefabcdefabcdefabcdef';
    expect(await machineName('machine-9012946498d2/', { build })).toBe('9012946498d2');
    expect(await machineName('/', { build })).toBe('abcdefabcdef');
  });

  test('finds the machine and the disk of a link, also of an earlier release', async () => {
    const { version } = list.packs[0]!;
    const recipe = offeredRecipe(version)!;
    const shared = { machine: '9012946498d2', recipe, version } as SharedMachine;
    const firmware = { version, recipeUrl: `firmware/${version}-${recipe}/recipe.json` };
    const all = async () => true;
    expect(await findRun(shared, '9012946498d2', '/qemu/', all)).toEqual({ run: { ...shared, dir: '/qemu/', current: true }, firmware });
    expect(await findRun(shared, '000000000000', '/qemu/', all)).toEqual({ run: { ...shared, dir: 'machine-9012946498d2/', current: false }, firmware });
    const old = await findRun({ ...shared, recipe: '000000000000' }, '9012946498d2', '/qemu/', all);
    expect(old).toMatchObject({ run: { dir: '/qemu/', current: false }, firmware: { recipeUrl: `firmware/${version}-000000000000/recipe.json` } });
  });

  test('opens a link in the declared successor of its emulator, and in its own where there is none', async () => {
    const [now, before] = [list, ...list.earlier] as [PublishedPacks, PublishedPacks];
    const [to, from] = (await machineDirs()).map((d) => machineIn(d)!) as [string, string];
    const { version } = list.packs[0]!;
    const shared = { machine: from, recipe: offeredRecipe(version)!, version } as SharedMachine;
    const declared = { ...now, earlier: [before], successors: [{ from, to }] } as PublishedPacks;
    const all = async () => true;
    const dirOf = async (own: string, there: (url: string) => Promise<boolean>, by: PublishedPacks) => {
      const found = await findRun(shared, own, '/qemu/', there, by);
      return 'run' in found ? [found.run.dir, found.run.current, found.run.machine] : found.refused;
    };
    // The link is the same as before: its name and with it its digest.
    expect(await dirOf(to, all, declared)).toEqual(['/qemu/', true, from]);
    expect(await dirOf('000000000000', all, declared)).toEqual([`machine-${to}/`, false, from]);
    // Not declared, not on the site by the list, or not there after all.
    for (const by of [{ ...declared, successors: [] }, { ...before, successors: declared.successors! }]) expect(await dirOf('000000000000', all, by)).toEqual([`machine-${from}/`, false, from]);
    expect(await dirOf('000000000000', async (url) => !url.includes(to), declared)).toEqual([`machine-${from}/`, false, from]);
  });

  test('says how far the run of a link is and how it ended', () => {
    const run = { at: 12, until: 185, same: null };
    expect(runText(run)).toStartWith('Repeating the run of the link: 0:12 of 3:05.');
    // A screen reader does not hear the time each second.
    expect(runText(run, false)).toBe(runText({ ...run, at: 13 }, false));
    expect(runText({ ...run, same: true })).toStartWith('This is exactly the state');
    expect(runText({ ...run, same: false })).toStartWith('This is not the state');
  });

  test('says which part of a link is gone', async () => {
    const shared = { machine: '9012946498d2', recipe: '0123456789ab', version: '5.2.0' } as SharedMachine;
    const without = (gone: string) => findRun(shared, '000000000000', '/', async (url) => !url.startsWith(gone));
    expect(await without('machine-')).toHaveProperty('refused', expect.stringContaining('emulator'));
    expect(await without('firmware/')).toHaveProperty('refused', expect.stringContaining('disk'));
  });

  test('a file that the program on this computer still downloads is there', async () => {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (q) => ({
      '/coming': new Response(null, { status: 503, headers: { 'Retry-After': '1' } }),
      '/busy': new Response(null, { status: 503 }),
      '/gone': new Response(null, { status: 404 }),
    })[new URL(q.url).pathname] ?? new Response('x') });
    try {
      const at = (path: string) => has(new URL(path, server.url).href);
      expect(await at('here')).toBe(true);
      expect(await at('coming')).toBe(true);
      expect(await at('gone')).toBe(false);
      await expect(at('busy')).rejects.toThrow('HTTP 503');
    } finally {
      await server.stop(true);
    }
  });

  test('leads others to the public page, not to their own computer', async () => {
    const shared = { machine: '9012946498d2', recipe: '0123456789ab', version: '5.2.0' } as SharedMachine;
    const at = (address: string) => new URL(address) as unknown as Location;
    const asked: string[] = [];
    const answer = (yes: boolean) => async (url: string) => { asked.push(url); return yes; };
    expect(await pageOf(shared, at('https://example.org/p/?a=1#x'), answer(false))).toEqual({ page: 'https://example.org/p/?a=1', reach: 'all' });
    expect(asked).toEqual([]);
    for (const local of ['http://127.0.0.1:8080/', 'http://localhost/', 'http://[::1]:81/']) {
      expect(await pageOf(shared, at(local), answer(true))).toEqual({ page: PUBLIC_PAGE, reach: 'all' });
      expect(await pageOf(shared, at(local), answer(false))).toEqual({ page: local, reach: 'here' });
      expect(await pageOf(shared, at(local), async () => { throw new TypeError('offline'); })).toEqual({ page: local, reach: 'unknown' });
    }
    expect(asked[0]).toBe(`${PUBLIC_PAGE}machine-9012946498d2/qemu-system-arm.js`);
    expect(asked[1]).toBe(`${PUBLIC_PAGE}firmware/5.2.0-0123456789ab/recipe.json`);
  });
});
