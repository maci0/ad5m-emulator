#!/usr/bin/env bun
// Proof before a release: v1.0.0 as it is published makes a printer, the new
// program moves it, v1.0.0 goes on with it through the link after a rollback, and
// the new one after that. With --new-first the new program makes the printer, with
// the eMMC in HS200, v1.0.0 goes on with it, and the new one after that. Each start
// runs until the home screen; after it ext4 must have noted no error.
// Loads the official firmware, so its directory must not leave this computer.
//
// Usage: bun tools/verify/try-move.ts NEW DIR [--new-first]
//
//   NEW  the program with a version above 1.0.0. In a directory with SHA256SUMS it
//        gets its parts from there, as from its release: that of stage-program.ts
//   DIR  a new directory for the home of the user, 2 GB
//
// SPDX-License-Identifier: GPL-2.0-or-later

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { isHome } from '../../web/src/twin/chapters.ts';
import { LiveClient } from '../bridge/roundtrip.ts';
import { sha256 } from '../local.ts';
import { fileSystems } from './file-systems.ts';
import { serveRelease } from './serve-release.ts';

const RELEASES = 'https://github.com/maci0/ad5m-emulator/releases';
const ASSET = 'ad5m-emulator-linux-x64';
const BOOT_MS = 12 * 60_000;
/** Of the machine: the start dialog stands still for up to 20 s, but is not the home screen. */
const SETTLED_NS = 2_000_000_000n;

const [fresh, where, order] = process.argv.slice(2);
if (!fresh || !where || existsSync(where) || order !== undefined && order !== '--new-first') throw new Error('usage: try-move.ts NEW DIR [--new-first], and DIR must not exist');
const home = resolve(where);
const bin = join(home, 'bin');
mkdirSync(bin, { recursive: true });
const env = { PATH: process.env['PATH']!, HOME: home, AD5M_NO_UPDATE_CHECK: '1' };
const program = join(bin, 'ad5m-emulator');
const [old, now] = [join(home, '.cache/ad5m-emulator/local'), join(home, '.local/share/ad5m-emulator/printers')];

const ok = (what: string, fine: boolean, more = ''): void => {
  if (!fine) throw new Error(`${what}: ${more || 'no'}`);
  console.log(`ok  ${what}`);
};
const kept = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => /^kept-.*\.img$/.test(f)) : []);
/** Not spawnSync: the server for the update is in this process. */
async function say(...args: string[]): Promise<string> {
  const p = Bun.spawn([program, ...args], { env: { ...env, AD5M_RELEASES: update.url.origin }, stdout: 'pipe', stderr: 'pipe', timeout: 120_000 });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if (await p.exited !== 0) throw new Error(`${args.join(' ')}: ${err}`);
  return out.trim();
}

/** Starts the printer, waits for the home screen, ends it. Returns what the program said. */
async function run(): Promise<string> {
  const p = Bun.spawn([program, '--port', '0'], { env: { ...env, AD5M_RELEASES: update.url.origin }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: BOOT_MS + 240_000 });
  let text = '';
  const reading = [p.stdout, p.stderr].map(async (from) => {
    for await (const part of from) text += new TextDecoder().decode(part);
  });
  for (; !/Open http\S+#native=\d+:[0-9a-f]+/.test(text); await Bun.sleep(100)) if (p.exitCode !== null) throw new Error(`ended early: ${text}`);
  const [, port, token] = /#native=(\d+):([0-9a-f]+)/.exec(text)!;
  const live = new LiveClient(new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`));
  const home = () => {
    const now = live.latest?.vtimeNs;
    live.states.clear();
    return now !== undefined && now - (live.screens.at(-1)?.ns ?? now) > SETTLED_NS && isHome(live.screen);
  };
  for (const end = Date.now() + BOOT_MS; !home(); await Bun.sleep(100)) {
    if (p.exitCode !== null || Date.now() > end) throw new Error(`no home screen, exit code ${p.exitCode}: ${text}`);
  }
  live.socket.close();
  p.kill('SIGINT');
  const code = await p.exited;
  await Promise.all(reading);
  ok('  the home screen, and Ctrl-C ends it with 0', code === 0, `${code}: ${text}`);
  return text;
}

const download = async (name: string) => (await fetch(`${RELEASES}/download/v1.0.0/${name}`)).bytes();
const [first, sums] = await Promise.all([download(ASSET), download('SHA256SUMS')]);
ok('v1.0.0 is the published file', new TextDecoder().decode(sums).includes(`${createHash('sha256').update(first).digest('hex')}  ${ASSET}\n`));
const newFirst = order !== undefined;
writeFileSync(program, newFirst ? readFileSync(fresh) : first, { mode: 0o755 });
const staged = dirname(resolve(fresh));
const staging = existsSync(join(staged, 'SHA256SUMS'));
const release = staging ? staged : join(home, 'release');
if (!staging) {
  mkdirSync(release);
  copyFileSync(fresh, join(release, ASSET));
  writeFileSync(join(release, 'SHA256SUMS'), `${await sha256(fresh)}  ${ASSET}\n`);
}
const version = Bun.spawnSync([resolve(fresh), '--version'], { env }).stdout.toString().trim().replace('ad5m-emulator ', '');
const update = serveRelease(release, version, 0, () => {});

await run();
const [name, ...more] = kept(newFirst ? now : old);
ok(`${newFirst ? version : 'v1.0.0'} made one printer`, name !== undefined && more.length === 0);
const [before, path] = [join(old, name!), join(now, name!)];
const { ino } = statSync(before);
let content = await sha256(before);
const whole = () => {
  const all = fileSystems(realpathSync(before));
  const bad = all.filter((f) => f.errors > 0 || f.marked);
  ok(`  ext4 has noted no error in its ${all.length} file systems`, all.length > 0 && bad.length === 0, JSON.stringify(bad));
};
whole();
const saved = async (what: string) => {
  const is = await sha256(path);
  ok(`  ${what} wrote to the same file`, is !== content && lstatSync(path).isFile() && statSync(path).ino === ino);
  content = is;
  whole();
  ok('  one printer, and the link to it', readlinkSync(before) === path && kept(old).length === 1 && kept(now).length === 1, [...kept(old), ...kept(now)].join(' '));
};

if (newFirst) {
  const note = `${path}.machine`;
  const mode = readFileSync(note, 'utf8');
  ok('its eMMC is in HS200', mode.includes('hs200'), mode);
  writeFileSync(program, first);
  ok('v1.0.0 goes on with it through the link', (await say('--version')).endsWith(' 1.0.0') && (await run()).includes('Going on with the disk'));
  await saved('v1.0.0');
  copyFileSync(fresh, program);
  ok('the new one goes on after it', (await run()).includes('Going on with the disk') && (await say('--version')).endsWith(version));
  await saved('the new one');
  ok('  the note about its eMMC is the same', readFileSync(note, 'utf8') === mode);
} else {
  ok(`update to ${version}`, (await say('update')).includes('Updated') && (await say('--version')).endsWith(version));
  const text = await run();
  ok('the new one moves it and goes on with it', text.includes(`The printer moved to ${path}.`) && text.includes('Going on with the disk'), text);
  ok('  only the user can read it', (statSync(path).mode & 0o777) === 0o600 && (statSync(now).mode & 0o777) === 0o700);
  await saved('the new one');

  ok('back to v1.0.0', (await say('update', '--rollback')).includes('Back to version 1.0.0') && (await say('--version')).endsWith(' 1.0.0'));
  ok('v1.0.0 goes on through the link', (await run()).includes('Going on with the disk'));
  await saved('v1.0.0');

  renameSync(join(bin, 'ad5m-emulator.previous'), program);
  ok('the new one goes on after it, without another move', !(await run()).includes('moved to') && (await say('--version')).endsWith(version));
  await saved('the new one');
}
await update.stop(true);
console.log(`ok  all of it. ${home} holds vendor files: delete it.`);
process.exit(0);
