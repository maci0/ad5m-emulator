// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { PublishedPacks, PublishedQemu } from '../../web/src/disk/published';
import { ad5mMachine } from '../../web/src/vm/ad5m';
import { checkState, parseStart, startOf, startOfSum, textOf, writeState } from '../../wasm/test/start-options';

const file = (sha256: string) => ({ size: 1, sha256 });
const release = (sum: string, more: Partial<PublishedQemu>): PublishedPacks =>
  ({ release: sum, packs: [], sources: [], qemu: { wasm: file(sum), js: file('j'), bootloader: file('b'), ...more } });
const list: PublishedPacks = {
  ...release('v13', { emmc: 'hs200', timed: true, cpuSpeed: true }),
  earlier: [release('new', { emmc: 'hs200', timed: true }), release('mid', { emmc: 'hs200' }), release('old', {})],
};

const { START } = process.env;
const dirs: string[] = [];
const dir = (at: string) => { const d = mkdtempSync(at); dirs.push(d); return d; };
afterEach(() => {
  if (START === undefined) delete process.env.START; else process.env.START = START;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true });
});

test.each([
  ['v13', 'emmc=hs200,timed,cpu-speed'],
  ['new', 'emmc=hs200,timed'],
  ['mid', 'emmc=hs200'],
  ['old', 'none'],
])('release %s starts with %s', (sum, text) => {
  expect(textOf(startOfSum(sum, list))).toBe(text);
  expect(parseStart(text)).toEqual(startOfSum(sum, list));
});

test('a build that is in no release starts as the newest one', () => {
  expect(startOfSum('mine', list)).toEqual({ emmc: 'hs200', timed: true, cpuSpeed: true });
});

test('an entry with an unknown value is an error, not a start without it', () => {
  expect(() => startOfSum('x', release('x', { emmc: 'hs400' }))).toThrow('unknown mode');
  expect(() => startOfSum('x', release('x', { timed: false }))).toThrow('unknown value');
  expect(() => startOfSum('x', release('x', { cpuSpeed: false }))).toThrow('unknown value');
});

test.each(['', 'hs200', 'emmc=', 'emmc=hs400', 'timed,none', 'timed '])('START=%p is refused', (text) => {
  expect(() => parseStart(text)).toThrow('start option');
});

test('START stands above the release, and the options reach QEMU', async () => {
  const root = new URL('../..', import.meta.url).pathname;
  mkdirSync(`${root}.scratch`, { recursive: true });
  const build = dir(`${root}.scratch/start-`);
  writeFileSync(`${build}/qemu-system-arm.wasm`, 'no release');
  delete process.env.START;
  expect(startOf(build.slice(root.length))).toEqual(startOfSum('no release'));
  process.env.START = 'emmc=hs200,timed,cpu-speed';
  const none = new Uint8Array();
  const boot = { kernel: none, dtb: none, logo: none, controllers: null, forgeX: null, software: null, startedOnce: false, boot0: true };
  const { args } = await ad5mMachine({ disk: { kind: 'blob', blob: new Blob() }, boot, startTime: new Date(0), ...startOf(build.slice(root.length)) });
  expect(args[args.indexOf('-M') + 1]).toBe('ad5m,emmc=hs200,cpu-speed=on');
  expect(args).toContain('t113-smhc.timing=on');
  expect(args).toContain('t113-ths.heat=on');
});

test('a saved machine goes on only as it was started', () => {
  const state = `${dir(`${tmpdir()}/start-`)}/menu.state`;
  writeState(state, new Uint8Array([1, 2]), { emmc: 'hs200', timed: true });
  expect(new Uint8Array(readFileSync(state))).toEqual(new Uint8Array([1, 2]));
  checkState(state, { emmc: 'hs200', timed: true });
  expect(() => checkState(state, { emmc: 'hs200' })).toThrow('was started with emmc=hs200,timed, this run has emmc=hs200');
  // Saved before the options were noted.
  rmSync(`${state}.start`);
  checkState(state, {});
  expect(() => checkState(state, { timed: true })).toThrow('was started with none');
});

test.each([
  ['replay', 'emmc=hs200,timed', { START: 'emmc=hs200' }, 'was recorded with emmc=hs200,timed, this run has emmc=hs200'],
  ['replay', 'emmc=hs200,timed', { START: 'emmc=hs200,timed', TIMED: '0' }, 'was recorded with emmc=hs200,timed, this run has emmc=hs200'],
  ['replay', undefined, { START: 'none' }, 'does not note its start options'],
  ['compare', 'emmc=hs200', {}, 'was started with emmc=hs200, '],
])('forge-x.ts %s stops at other start options: %p, %p', (mode, start, env, message) => {
  const at = dir(`${tmpdir()}/start-`);
  const run = (name: string, noted: string | undefined) => {
    writeFileSync(`${at}/${name}`, JSON.stringify({ startTime: 0, start: noted, replay: { inputs: [], checks: [], until: '0' }, digests: ['1 a'], disk: '' }));
    return `${at}/${name}`;
  };
  const args = mode === 'compare' ? [run('a', start), run('b', 'none')] : ['no-disk', 'no-package', run('a', start), `${at}/out`];
  const { TIMED: _, ...rest } = process.env;
  const { exitCode, stderr } = Bun.spawnSync([process.execPath, new URL('../../wasm/test/forge-x.ts', import.meta.url).pathname, mode, ...args], { env: { ...rest, ...env }, timeout: 20_000 });
  expect(stderr.toString()).toContain(message);
  expect(exitCode).toBe(1);
}, 30_000);
