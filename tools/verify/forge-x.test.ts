// The way of Forge-X's package from its release into the site, with a made-up
// package and a local server in place of GitHub, and whether the entry of the
// page, the workflow, the scanner and the licence texts mean the same file.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FORGE_X } from '../../web/src/disk/installers.ts';
import type { LicenceData } from '../../web/src/licences/render.ts';
import { addForgeX, fetchPacks, FORGE_X_DIR, forgeXEnv, keepForgeX, MAX_SITE } from './packs.ts';
import { ACCEPTED } from './scan-artifact.ts';

const ROOT = join(import.meta.dir, '../..');
const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const GOOD = 'the package of the release';

let dir = '';
let answers: (() => Response)[] = [];
let asked = 0;
let server: ReturnType<typeof Bun.serve>;
const at = (...p: string[]) => join(dir, ...p);
const of = () => ({ name: 'Adventurer5MPro-X.tgz', size: GOOD.length, sha256: hash(GOOD), link: `http://127.0.0.1:${server.port}/x.tgz` });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-forge-x-'));
  mkdirSync(at('site', 'assets'), { recursive: true });
  [answers, asked] = [[], 0];
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => { asked++; return (answers.shift() ?? (() => new Response(GOOD)))(); } });
});
afterEach(async () => {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const built = (script = `load("${FORGE_X_DIR}Adventurer5MPro-X.tgz")`) => writeFileSync(at('site', 'assets', 'index.js'), script);

test('the package is loaded once and kept', async () => {
  await keepForgeX(at('keep'), of(), 0);
  await keepForgeX(at('keep'), of(), 0);
  expect([asked, readdirSync(at('keep'))]).toEqual([1, ['Adventurer5MPro-X.tgz']]);
  // A cache of the workflow that has another file.
  writeFileSync(at('keep', of().name), 'the package of the relaese');
  await keepForgeX(at('keep'), of(), 0);
  expect([asked, readFileSync(at('keep', of().name), 'utf8')]).toEqual([2, GOOD]);
});

test('a failed download is tried once more', async () => {
  answers = [() => new Response(null, { status: 503 })];
  await keepForgeX(at('keep'), of(), 0);
  expect([asked, existsSync(at('keep', of().name))]).toEqual([2, true]);
});

test('nothing but the right file is ever kept or published', async () => {
  built();
  for (const [answer, message] of [
    [() => new Response('the package of the relaese'), 'SHA-256 differs'], [() => new Response(GOOD.slice(1)), 'bytes, expected'], [() => new Response(null, { status: 404 }), 'HTTP 404'],
  ] as const) {
    answers = [answer, answer];
    writeFileSync(at('site', 'old'), '');
    mkdirSync(at('keep'), { recursive: true });
    writeFileSync(at('keep', of().name), 'an old one');
    await expect(keepForgeX(at('keep'), of(), 0)).rejects.toThrow(message);
    expect(readdirSync(at('keep'))).toEqual([]);
    expect(() => addForgeX(at('site'), at('keep'), of())).toThrow('does not have the right Adventurer5MPro-X.tgz');
    expect(existsSync(at('site', FORGE_X_DIR))).toBe(false);
  }
  mkdirSync(at('keep'), { recursive: true });
  writeFileSync(at('keep', of().name), 'the package of the relaese');
  expect(() => addForgeX(at('site'), at('keep'), of())).toThrow('does not have the right');
  expect(() => addForgeX(at('site'), undefined, of())).toThrow('--forge-x is missing');
});

test('the site gets it under its own name, with the licence files beside it', async () => {
  built();
  await keepForgeX(at('keep'), of(), 0);
  expect(addForgeX(at('site'), at('keep'), of())).toBe(true);
  expect(readdirSync(at('site', FORGE_X_DIR)).sort()).toEqual(['Adventurer5MPro-X.tgz', 'LICENSE', 'LICENSE-BINARIES.md', 'LICENSE-KISSFFT.txt', 'LICENSE-LIBJPEG.txt', 'SOURCE.txt']);
  expect(readFileSync(at('site', FORGE_X_DIR, of().name), 'utf8')).toBe(GOOD);
  // A second run over the same directory.
  expect(addForgeX(at('site'), at('keep'), of())).toBe(true);
});

test('a site that was built without its address gets no package', async () => {
  built('nothing');
  await keepForgeX(at('keep'), of(), 0);
  expect(addForgeX(at('site'), at('keep'), of())).toBe(false);
  expect(existsSync(at('site', FORGE_X_DIR))).toBe(false);
});

test('the limit of the site counts it', async () => {
  const nothing = { release: null, packs: [], sources: [] };
  const none = { boot: new Map(), qemu: new Map(), pack: new Map(), native: new Map(), windows: new Map(), macos: new Map() };
  mkdirSync(at('site', FORGE_X_DIR));
  const file = Bun.file(at('site', FORGE_X_DIR, 'big'));
  await Bun.write(file, '');
  Bun.spawnSync(['truncate', '-s', String(MAX_SITE), at('site', FORGE_X_DIR, 'big')]);
  expect(await fetchPacks(nothing, at('site'), none)).toEqual([]);
  writeFileSync(at('site', 'index.html'), 'x');
  await expect(fetchPacks(nothing, at('site'), none)).rejects.toThrow('more than our limit');
});

test('without the package the step succeeds, warns, and tells the build nothing', () => {
  // The real address, on a computer without a network: the proxy does not exist.
  const env = { ...process.env, https_proxy: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1' };
  const run = Bun.spawnSync(['bun', join(ROOT, 'tools/verify/packs.ts'), 'forge-x', at('keep')], { env, timeout: 60_000 });
  expect([run.exitCode, run.stdout.toString()]).toEqual([0, '']);
  expect(run.stderr.toString()).toStartWith(`::warning title=The site has no copy of Forge-X::${FORGE_X.link} could not be downloaded`);
});

test('entry, workflow, scanner and licence files mean the same release', () => {
  expect(FORGE_X_DIR).toBe(`forge-x-${/^Forge-X (.+)$/.exec(FORGE_X.label)?.[1]}/`);
  expect([...ACCEPTED.keys()]).toEqual([FORGE_X.sha256]);
  const { components } = JSON.parse(readFileSync(join(ROOT, 'web/src/licences/data.json'), 'utf8')) as LicenceData;
  const [part, ...others] = components.filter((c) => c.group === 'forge-x');
  expect(others).toEqual([]);
  expect(`forge-x-${part!.version}/`).toBe(FORGE_X_DIR);
  expect<string>(FORGE_X.link).toBe(`https://github.com/DrA1ex/ff5m/releases/download/${part!.version}/${FORGE_X.name}`);
  const texts = Object.fromEntries(part!.texts.map((t) => [t.name, readFileSync(join(ROOT, 'web/src/licences/texts', t.file))]));
  const { 'SOURCE.txt': source, ...theirs } = texts;
  // Of the files at the tag 1.4.2 of DrA1ex/ff5m. The package has the same ones.
  expect(Object.fromEntries(Object.entries(theirs).map(([name, data]) => [name, hash(data)]))).toEqual({
    LICENSE: '3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986',
    'LICENSE-BINARIES.md': 'eec2bea8760403d6858ba25caf2962baf85f2e4f6e0e47983ecb9d59898cfe07',
    'LICENSE-KISSFFT.txt': 'd6d33ce1fb21dcc3193cf211236fee62d03826793bdc812c761d79686d851304',
    'LICENSE-LIBJPEG.txt': 'cf235213ac59f7404ba9ddd8b6afa722a17ae2ef05c462ef2dd4de7f1182bec2',
  });
  expect(source!.toString()).toContain(`${FORGE_X.name} is an unchanged copy`);
  expect(source!.toString()).toContain(FORGE_X.sha256);
});

test('the workflow asks for the package before the build, and puts it into the site before the list and the scan', () => {
  const steps = readFileSync(join(ROOT, '.github/workflows/pages.yml'), 'utf8');
  const places = ['path: forge-x\n', 'packs.ts forge-x forge-x >> "$GITHUB_ENV"', 'bun run --cwd web build', 'packs.ts fetch dist --forge-x forge-x', 'site-files.ts write dist', 'scan-artifact.ts dist'].map((s) => steps.indexOf(s));
  expect(places).not.toContain(-1);
  expect(places).toEqual([...places].sort((a, b) => a - b));
  expect(forgeXEnv).toBe(`VITE_FORGE_X=${FORGE_X_DIR}\n`);
});
