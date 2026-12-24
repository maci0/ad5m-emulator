// scripts/install.ps1 with a small program from a server that answers like
// GitHub: in Windows with its own PowerShell 5.1 and the newer one, in Linux with
// the newer one if it is there. Never skipped in Windows.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

setDefaultTimeout(60_000);
const windows = process.platform === 'win32';
const ASSET = 'ad5m-emulator-windows-x64.exe';
const SCRIPT = readFileSync(join(import.meta.dir, '../scripts/install.ps1'), 'utf8');
const all = mkdtempSync(join(tmpdir(), 'ad5m-install-'));
const sha = (d: string | Uint8Array) => new Bun.CryptoHasher('sha256').update(d).digest('hex');
/** By what it prints. */
const programs = new Map<string, Uint8Array>();
const programOf = (version: string) => programs.get(version)!;
const VERSIONS = ['1.0.0', '1.1.0', '1.2.0', 'broken'];
beforeAll(() => {
  for (const v of VERSIONS) {
    if (!windows) {
      programs.set(v, new TextEncoder().encode(v === 'broken' ? '#!/bin/sh\nexit 127\n' : `#!/bin/sh\necho "ad5m-emulator ${v}"\n`));
      continue;
    }
    const file = join(all, `${v}.exe`);
    const main = v === 'broken' ? 'return 127;' : `System.Console.WriteLine("ad5m-emulator ${v}"); return 0;`;
    // PowerShell 5.1 has a compiler for C#.
    const r = Bun.spawnSync(['powershell', '-NoProfile', '-Command', `Add-Type -TypeDefinition 'class P { static int Main() { ${main} } }' -OutputType ConsoleApplication -OutputAssembly '${file}'`], { timeout: 50_000 });
    if (!r.success) throw new Error(r.stderr.toString());
    programs.set(v, readFileSync(file));
  }
});

let answers: Map<string, () => Response>;
let asked: string[] = [];
let local: string;
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => {
  const { pathname } = new URL(req.url);
  asked.push(pathname);
  return answers.get(pathname)?.() ?? new Response('no', { status: 404 });
} });

const publish = (version: string, text: Uint8Array = programOf(version), sum = sha(text)) => {
  answers.set('/latest', () => new Response(null, { status: 302, headers: { Location: `/tag/v${version}` } }));
  answers.set(`/tag/v${version}`, () => new Response('page'));
  answers.set(`/download/v${version}/SHA256SUMS`, () => new Response(`${sha('x')}  other-${ASSET}\n${sum}  ${ASSET}\n${sha('y')}  ad5m-emulator-linux-x64\n`));
  answers.set(`/download/v${version}/${ASSET}`, () => new Response(new Uint8Array(text)));
};
beforeEach(() => {
  local = mkdtempSync(join(all, 'local with ä-'));
  answers = new Map();
  asked = [];
  publish('1.0.0');
});
afterAll(async () => {
  await server.stop(true);
  rmSync(all, { recursive: true, force: true });
});

function swapIn(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`install.ps1 has no ${from}`);
  return text.replace(from, () => to);
}
let shell = '';
/** The mark of a program is a thing of Linux. The waits between tries are left out. */
const script = (): string => [["'https://github.com/maci0/ad5m-emulator/releases'", `'http://127.0.0.1:${server.port}'`], ...(windows ? [] : [['$said = try {', '$said = try { chmod +x $new;']]), ['Start-Sleep -Seconds $try', '']]
  .reduce((text, [from, to]) => swapIn(text, from!, to!), SCRIPT);
async function install({ processor = 'AMD64', text = script() } = {}) {
  const file = join(local, 'script');
  writeFileSync(file, text);
  // The error as it is: a PowerShell without a terminal breaks its own report into lines of 80.
  const command = `[Console]::OutputEncoding = [Text.Encoding]::UTF8; try { Get-Content -Raw -LiteralPath '${file}' | Invoke-Expression; 'the session goes on' } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  const r = Bun.spawn([shell, '-NoProfile', '-Command', command], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 50_000, env: { ...process.env, ...(windows ? {} : { HOME: local }), LOCALAPPDATA: local, PROCESSOR_ARCHITECTURE: processor },
  });
  const [out, err] = await Promise.all([new Response(r.stdout).text(), new Response(r.stderr).text()]);
  return { code: await r.exited, out: out.replaceAll('\r\n', '\n').replace('\ufeff', ''), err };
}
const bin = () => join(local, 'Programs/ad5m-emulator');
const program = () => join(bin(), 'ad5m-emulator.exe');
const start = (path = program()) => Bun.spawnSync([path]).stdout.toString().replaceAll('\r\n', '\n');

test('the script has only ASCII, or Windows PowerShell 5.1 misreads it', () => expect(SCRIPT).toMatch(/^[\x00-\x7f]*$/));

describe.each(windows ? ['powershell', 'pwsh'] : ['pwsh'])('%s', (name) => {
  const run = test.skipIf(!windows && !Bun.which(name));
  beforeEach(() => void (shell = name));

  run('installs one file, does nothing the second time, and keeps the older version', async () => {
    const r = await install();
    expect([r.err, r.code, readdirSync(bin()), start()]).toEqual(['', 0, ['ad5m-emulator.exe'], 'ad5m-emulator 1.0.0\n']);
    expect(r.out).toContain(`Start it with: & "${program()}"\nthe session goes on\n`);
    expect((await install()).out).toContain('is installed already');
    expect(asked.filter((path) => path.endsWith('.exe'))).toHaveLength(1);
    for (const [version, before] of [['1.1.0', '1.0.0'], ['1.2.0', '1.1.0']] as const) {
      publish(version);
      expect((await install()).code).toBe(0);
      expect(readdirSync(bin()).sort()).toEqual(['ad5m-emulator.exe', 'ad5m-emulator.previous.exe']);
      expect([start(), start(join(bin(), 'ad5m-emulator.previous.exe'))]).toEqual([`ad5m-emulator ${version}\n`, `ad5m-emulator ${before}\n`]);
    }
  });

  const fails = async (says: string) => {
    const r = await install();
    expect(r.err).toContain('Not installed: ');
    expect(r.err).toContain(says);
    expect([r.code, readdirSync(bin()), start()]).toEqual([1, ['ad5m-emulator.exe'], 'ad5m-emulator 1.0.0\n']);
  };
  run('a broken file leaves the older version and nothing half', async () => {
    await install();
    publish('1.1.0', programOf('1.1.0'), sha('other'));
    await fails('not the one of the release');
    publish('1.1.0');
    answers.delete(`/download/v1.1.0/${ASSET}`);
    await fails('the program did not come');
    publish('1.1.0', programOf('broken'));
    await fails('does not start on this computer');
  });
  run('a release without the program, and no answer, leave the older version', async () => {
    await install();
    publish('1.1.0');
    answers.set('/download/v1.1.0/SHA256SUMS', () => new Response(`${sha('x')}  other\n`));
    await fails('version 1.1.0 has no program for this system');
    answers.set('/latest', () => new Response('no version'));
    await fails('GitHub names no version');
    answers.set('/latest', () => new Response('', { status: 429 }));
    await fails('GitHub could not be reached');
  });

  run('another processor gets a sentence, and a script that is cut off does nothing', async () => {
    expect((await install({ processor: 'ARM64' })).err).toContain('for Windows on x86-64 only, and this is ARM64');
    for (const cut of [0.5, 0.95]) await install({ text: script().slice(0, Math.floor(script().length * cut)) });
    expect([asked, existsSync(join(local, 'Programs'))]).toEqual([[], false]);
  });
});
