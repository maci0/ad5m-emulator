#!/usr/bin/env bun
// Tries ad5m-emulator on this system without the native machine: the install
// script, the page of --browser, an update and a rollback while the program
// runs, its end, and that nothing of it is left. All in a new directory whose
// name has a space and an umlaut. Used by .github/workflows/bundles.yml.
//
// Usage: bun tools/verify/try-program.ts PROGRAM NEXT [FILES]
//
//   NEXT   the same program with a higher version
//   FILES  directory with the files of PROGRAM's release, if that is not public
//
// The native machine is not tried: that needs a QEMU for this system.
// SPDX-License-Identifier: GPL-2.0-or-later

import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SYSTEM } from '../bridge/system.ts';
import { systemName } from '../native.ts';
import { serveRelease } from './serve-release.ts';

const RUN_MS = 60_000;
const ROOT = resolve(import.meta.dir, '../..');
const windows = SYSTEM === 'windows';
const asset = `ad5m-emulator-${systemName()}${windows ? '.exe' : ''}`;

const home = join(realpathSync(mkdtempSync(join(tmpdir(), 'ad5m-try-'))), 'a directory, ä');
mkdirSync(home);
const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'local'), XDG_CACHE_HOME: undefined, AD5M_NO_UPDATE_CHECK: '1' };

const ok = (what: string, fine: boolean, more = ''): void => {
  if (!fine) throw new Error(`${what}: ${more || 'no'}`);
  console.log(`ok  ${what}`);
};
async function say(cmd: string[], releases = ''): Promise<{ code: number; text: string }> {
  const p = Bun.spawn(cmd, { env: { ...env, AD5M_RELEASES: releases }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: RUN_MS });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, text: out + err };
}
const versionOf = async (path: string): Promise<string> => (await say([path, '--version'])).text.trim().replace('ad5m-emulator ', '');

/** A server with the one program as a release. */
async function release(program: string): Promise<{ version: string; url: string; stop: () => Promise<void> }> {
  const dir = mkdtempSync(join(home, 'release-'));
  copyFileSync(program, join(dir, asset));
  writeFileSync(join(dir, 'SHA256SUMS'), `${createHash('sha256').update(readFileSync(program)).digest('hex')}  ${asset}\n`);
  const version = await versionOf(program);
  const server = serveRelease(dir, version, 0, () => {});
  return { version, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

function installer(url: string): string[][] {
  const name = windows ? 'install.ps1' : 'install.sh';
  const text = readFileSync(join(ROOT, 'scripts', name), 'utf8');
  const script = join(home, name);
  writeFileSync(script, text.replace(/releases = '.*'/, `releases = '${url}'`).replace(/releases=http.*/, `releases=${url}`));
  if (!windows) return [['sh', script]];
  // As a user does it: the text goes to iex. The one of Windows and the newer one.
  return ['powershell', 'pwsh'].filter((shell) => Bun.which(shell)).map((shell) => [shell, '-NoProfile', '-Command', `Get-Content -Raw -LiteralPath '${script}' | Invoke-Expression`]);
}

async function main([first, second, files]: string[]): Promise<void> {
  if (!first || !second) throw new Error('usage: try-program.ts PROGRAM NEXT [FILES]');
  const [now, next] = [await release(resolve(first)), await release(resolve(second))];
  ok('two versions', now.version !== next.version, now.version);
  for (const command of installer(now.url)) {
    const r = await say(command);
    ok(`${command[0]} installs`, r.code === 0, r.text);
  }
  const bin = windows ? join(home, 'local/Programs/ad5m-emulator') : join(home, '.local/bin');
  const program = join(bin, `ad5m-emulator${windows ? '.exe' : ''}`);
  ok('the installed program has its version', await versionOf(program) === now.version);
  ok('the licences are inside', (await say([program, '--licences'])).text.length > 10_000);
  const help = await say([program, '--help']);
  ok('its files are in the directory of the user', help.code === 0 && help.text.includes(home), help.text);

  const draft = files === undefined ? undefined : serveRelease(resolve(files), now.version, 0, () => {});
  const running = Bun.spawn([program, '--browser', '--port', '0'], { env: { ...env, AD5M_RELEASES: draft ? `http://127.0.0.1:${draft.port}` : '' }, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });
  const late = setTimeout(() => running.kill('SIGKILL'), 3 * RUN_MS);
  let text = '';
  for await (const part of running.stdout) if (/Open http:\S+/.test(text += new TextDecoder().decode(part))) break;
  const page = /Open (http:\S+)/.exec(text)?.[1];
  ok('it names the address of the page', page !== undefined, text);
  const answers = async () => (await fetch(page!)).status === 200;
  ok('the page answers', await answers());

  for (const [args, want] of [[['update'], next.version], [['update', '--rollback'], now.version], [['update'], next.version]] as const) {
    const r = await say([program, ...args], next.url);
    ok(`${args.join(' ')} while the first one runs`, r.code === 0 && await versionOf(program) === want, r.text);
  }
  ok('the first one still answers', await answers());
  running.kill('SIGINT');
  const code = await running.exited;
  clearTimeout(late);
  // Bun ends a process of Windows without a signal.
  ok('it ends', windows || code === 0, String(code));
  const r = await say([program, 'update', '--rollback']);
  ok('a rollback after the end', r.code === 0 && await versionOf(program) === now.version, r.text);
  const left = readdirSync(bin).sort();
  console.log(left.join('\n'));
  ok('only the program and the one before are left', left.length === 2, left.join(' '));
  await Promise.all([now.stop(), next.stop(), draft?.stop(true)]);
}

try {
  await main(process.argv.slice(2));
  // Windows does not delete what a process still uses.
  rmSync(resolve(home, '..'), { recursive: true, maxRetries: 10, retryDelay: 200 });
  console.log('ok  nothing of it runs any more');
} catch (e) {
  console.error(`failed  ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
