// scripts/install.sh with a small program from a server that answers like GitHub.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ASSET = 'ad5m-emulator-linux-x64';
const SCRIPT = readFileSync(join(import.meta.dir, '../scripts/install.sh'), 'utf8');
const all = mkdtempSync(join(tmpdir(), 'ad5m-install-'));
const sha = (d: string) => new Bun.CryptoHasher('sha256').update(d).digest('hex');
const programOf = (version: string) => `#!/bin/sh\n# github.com/maci0/ad5m-emulator\necho "ad5m-emulator ${version}"\n`;

let answers: Map<string, () => Response>;
let asked: string[] = [];
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => {
  const { pathname } = new URL(req.url);
  asked.push(pathname);
  return answers.get(pathname)?.() ?? new Response('no', { status: 404 });
} });
let home: string;

const publish = (version: string, text = programOf(version), sum = sha(text)) => {
  answers.set('/latest', () => new Response(null, { status: 302, headers: { Location: `/tag/v${version}` } }));
  answers.set(`/tag/v${version}`, () => new Response('page'));
  answers.set(`/download/v${version}/SHA256SUMS`, () => new Response(`${sha('x')}  other-${ASSET}\n${sum}  ${ASSET}\n${sha('y')}  ${ASSET}.exe\n`));
  answers.set(`/download/v${version}/${ASSET}`, () => new Response(text));
};
beforeEach(() => {
  home = mkdtempSync(join(all, 'home with ü-'));
  answers = new Map();
  asked = [];
  publish('1.0.0');
});
afterAll(async () => {
  await server.stop(true);
  rmSync(all, { recursive: true, force: true });
});

const RELEASES = /releases=.*/;
const script = (): string => {
  if (!RELEASES.test(SCRIPT)) throw new Error('install.sh has no releases=');
  // Retries of curl wait for seconds.
  return SCRIPT.replace(RELEASES, `releases=http://127.0.0.1:${server.port}`).replace('--retry 3 ', '');
};
/** Given to sh on its standard input, as after `curl ... |`. `cut`: only this share of the script arrives. */
async function install({ env = {}, path = '', cut = 1 }: { env?: Record<string, string>; path?: string; cut?: number } = {}) {
  const text = script();
  const r = Bun.spawn(['sh'], { stdin: new Blob([cut === 1 ? text : text.slice(0, Math.floor(text.length * cut))]), stdout: 'pipe', stderr: 'pipe', timeout: 20_000, env: { HOME: home, PATH: `${path}${process.env['PATH']}`, ...env } });
  const [out, err] = await Promise.all([new Response(r.stdout).text(), new Response(r.stderr).text()]);
  return { code: await r.exited, out, err };
}
const bin = () => join(home, '.local/bin');
const program = () => join(bin(), 'ad5m-emulator');
const start = (path = program()) => Bun.spawnSync([path]).stdout.toString();

test('puts one file into ~/.local/bin, and tells what is missing on PATH', async () => {
  const r = await install();
  expect([r.code, r.err.includes('Not installed')]).toEqual([0, false]);
  expect(readdirSync(bin())).toEqual(['ad5m-emulator']);
  expect(start()).toBe('ad5m-emulator 1.0.0\n');
  expect(r.out).toContain(`${bin()} is not on your PATH`);
  const again = await install({ path: `${bin()}:` });
  expect(again.out).toBe(`ad5m-emulator 1.0.0 is installed already: ${program()}\nStart it with: ad5m-emulator\n`);
  // It was not loaded again.
  expect(asked.filter((path) => path.endsWith(ASSET))).toHaveLength(1);
});

test('a second run with a newer version replaces it and keeps the older one beside it', async () => {
  await install();
  publish('1.1.0');
  expect((await install()).code).toBe(0);
  expect(readdirSync(bin()).sort()).toEqual(['ad5m-emulator', 'ad5m-emulator.previous']);
  expect([start(), start(`${program()}.previous`)]).toEqual(['ad5m-emulator 1.1.0\n', 'ad5m-emulator 1.0.0\n']);
});

test('two at once end with one whole program', async () => {
  const both = await Promise.all([install(), install()]);
  expect(both.map((r) => r.code)).toEqual([0, 0]);
  expect(start()).toBe('ad5m-emulator 1.0.0\n');
  expect(readdirSync(bin()).filter((f) => f.startsWith('.'))).toEqual([]);
});

test('a file or a link of somebody else stays, and nothing is loaded', async () => {
  mkdirSync(bin(), { recursive: true });
  writeFileSync(program(), 'mine');
  const words = `Not installed: ${program()} is there already and is not from this project. Move it away first.\n`;
  expect(await install()).toEqual({ code: 1, out: '', err: words });
  expect(readFileSync(program(), 'utf8')).toBe('mine');
  rmSync(program());
  symlinkSync('/elsewhere', program());
  expect((await install()).err).toBe(words);
  expect(asked).toEqual([]);
});

test('whatever fails leaves the older version and nothing half', async () => {
  await install();
  const fails = async (says: string) => {
    const r = await install();
    expect(r.err).toContain('Not installed: ');
    expect(r.err).toContain(says);
    expect([r.code, readdirSync(bin()), start()]).toEqual([1, ['ad5m-emulator'], 'ad5m-emulator 1.0.0\n']);
  };
  publish('1.1.0', programOf('1.1.0'), sha('other'));
  await fails('not the one of the release');
  publish('1.1.0');
  answers.set(`/download/v1.1.0/${ASSET}`, () => new Response(programOf('1.1.0').slice(0, 30)));
  await fails('not the one of the release');
  answers.delete(`/download/v1.1.0/${ASSET}`);
  await fails('the download did not end well');
  answers.set('/download/v1.1.0/SHA256SUMS', () => new Response(`${sha('x')}  other\n`));
  await fails('version 1.1.0 has no program for this system');
  answers.delete('/download/v1.1.0/SHA256SUMS');
  await fails('the list of checksums did not come');
  publish('1.1.0', '#!/bin/sh\nexit 127\n');
  await fails('does not start on this computer');
  answers.set('/latest', () => new Response('no version', { status: 200 }));
  await fails('GitHub names no version');
  answers.set('/latest', () => new Response('', { status: 429 }));
  await fails('GitHub could not be reached');
});

test.skipIf(process.getuid?.() === 0)('a directory without the right to write', async () => {
  mkdirSync(bin(), { recursive: true });
  chmodSync(bin(), 0o500);
  const r = await install();
  chmodSync(bin(), 0o700);
  expect([r.code, asked, existsSync(program())]).toEqual([1, [], false]);
  expect(r.err).toContain('nothing can be written to');
});

test('another system gets a sentence', async () => {
  const tools = join(home, 'tools');
  mkdirSync(tools);
  writeFileSync(join(tools, 'uname'), '#!/bin/sh\n[ "$1" = -s ] && echo Linux || echo riscv64\n', { mode: 0o755 });
  const r = await install({ path: `${tools}:` });
  expect([r.code, asked]).toEqual([1, []]);
  expect(r.err).toContain('there is no program for Linux riscv64');
});

test('a Mac gets the program of its processor, also from a shell for Intel', async () => {
  const tools = join(home, 'tools');
  mkdirSync(tools);
  for (const [machine, translated, want] of [['arm64', 0, 'arm64'], ['x86_64', 1, 'arm64'], ['x86_64', 0, 'x64']] as const) {
    writeFileSync(join(tools, 'uname'), `#!/bin/sh\n[ "$1" = -s ] && echo Darwin || echo ${machine}\n`, { mode: 0o755 });
    writeFileSync(join(tools, 'sysctl'), `#!/bin/sh\necho ${translated}\n`, { mode: 0o755 });
    const text = programOf(want);
    answers.set('/download/v1.0.0/SHA256SUMS', () => new Response(`${sha(text)}  ad5m-emulator-macos-${want}\n`));
    answers.set(`/download/v1.0.0/ad5m-emulator-macos-${want}`, () => new Response(text));
    const r = await install({ path: `${tools}:` });
    expect([r.code, start()]).toEqual([0, `ad5m-emulator ${want}\n`]);
  }
});

test('the line for PATH goes into the file that the shell of the user reads', async () => {
  const hint = async (shell: string) => /add this line to (\S+) and log in again:\n +(.*)\n/.exec((await install({ env: { SHELL: shell } })).out)!.slice(1);
  const line = 'export PATH="$HOME/.local/bin:$PATH"';
  expect(await hint('/usr/bin/zsh')).toEqual(['~/.zprofile', line]);
  expect(await hint('/usr/bin/fish')).toEqual(['~/.config/fish/config.fish', 'fish_add_path "$HOME/.local/bin"']);
  for (const shell of ['/bin/bash', '/bin/dash', '']) expect(await hint(shell)).toEqual(['~/.profile', line]);
  writeFileSync(join(home, '.bash_login'), '');
  expect((await hint('/bin/bash'))[0]).toBe('~/.bash_login');
  writeFileSync(join(home, '.bash_profile'), '');
  expect((await hint('/bin/bash'))[0]).toBe('~/.bash_profile');
});

test('a script that is cut off anywhere does nothing', async () => {
  // The last leaves an open quote after "main".
  for (const cut of [0.25, 0.5, 0.9, 1 - 4 / script().length]) await install({ cut });
  expect(readdirSync(home)).toEqual([]);
  expect(asked).toEqual([]);
});

test('stopped by Ctrl-C it leaves nothing half', async () => {
  answers.set(`/download/v1.0.0/${ASSET}`, () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(programOf('1.0.0').slice(0, 30))); } })));
  const r = Bun.spawn(['sh', '-c', script()], { env: { HOME: home, PATH: process.env['PATH']! }, stdout: 'ignore', stderr: 'ignore', detached: true });
  for (const end = Date.now() + 10_000; !asked.some((path) => path.endsWith(ASSET)) && Date.now() < end;) await Bun.sleep(20);
  process.kill(-r.pid, 'SIGINT');
  expect(await r.exited).not.toBe(0);
  expect(readdirSync(bin())).toEqual([]);
});
