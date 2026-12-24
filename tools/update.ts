// Replaces the program that is one file by a newer one, and looks for that.
//
// A release has the program for each system and SHA256SUMS. The checksum finds a
// download that is broken. It does not help against somebody who controls the
// project's GitHub account: the file with the checksums comes from there too.
// Nothing about the user or the computer is sent.
// SPDX-License-Identifier: GPL-2.0-or-later

import { accessSync, chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { SYSTEM, type System } from './bridge/system.ts';
import { fetchBytes, type FetchBytesOptions } from '../web/src/fetch-bytes.ts';
import { take } from './lock.ts';
import { mb, progress } from './progress.ts';

const HOUR_MS = 3_600_000;
export const CHECK_EVERY_MS = 6 * HOUR_MS;
const ANSWER_MS = 10_000;
const TRIAL_MS = 60_000;
const SUMS = 'SHA256SUMS';
const SUMS_BYTES = 100_000;
const HEADERS = { 'User-Agent': 'ad5m-emulator' };
const STORED = 'latest-version.json';
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

export interface Program {
  /** How the user starts it. */
  command: string;
  version: string;
  /** The file that runs. */
  path: string;
  /** Its name in a release. */
  asset: string;
  /** Page of the releases, without a slash at its end. */
  releases: string;
  /** For tests. */
  retryAfterMs?: FetchBytesOptions['retryAfterMs'];
}

/** Above 0 if `a` is newer than `b`. */
export function compare(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number)) as [number[], number[]];
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
}

/** Asked too often, or the service is down: the next question has time. */
class AskedTooOften extends Error {}

/** Version of the latest release. GitHub leads to it from a fixed address, which has no limit like that of its API. */
export async function latest({ releases }: Pick<Program, 'releases'>): Promise<string> {
  let answer: Response;
  try {
    answer = await fetch(`${releases}/latest`, { redirect: 'manual', headers: HEADERS, signal: AbortSignal.timeout(ANSWER_MS) });
  } catch {
    throw new Error(`${new URL(releases).hostname} could not be reached. Is this computer online?`);
  }
  await answer.body?.cancel();
  if (answer.status === 429 || answer.status === 403) throw new AskedTooOften(`${new URL(releases).hostname} takes no more questions from this address for now (HTTP ${answer.status}). Try again later.`);
  // Only digits and dots of an answer are ever shown.
  const version = /\/releases\/tag\/v([\d.]+)$/.exec(answer.headers.get('location') ?? '')?.[1];
  if (version === undefined || !VERSION.test(version)) throw new Error(`${new URL(releases).hostname} names no version of ad5m-emulator (HTTP ${answer.status}).`);
  return version;
}

const reason = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? (e instanceof Error ? e.message : String(e));

function needWrite(path: string): void {
  const dir = dirname(path);
  try {
    accessSync(dir, constants.W_OK);
  } catch (e) {
    throw new Error(`Nothing can be written to ${dir}: ${reason(e)}. The program there stays as it is.`);
  }
}

/** Throws unless the file at `path` runs here and is `version`, if given. Returns its version. */
function trial(path: string, version?: string): string {
  let said = '';
  try {
    said = Bun.spawnSync([path, '--version'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: TRIAL_MS }).stdout.toString();
  } catch {
    // Told below.
  }
  const found = /^ad5m-emulator (\S+)\n$/.exec(said)?.[1];
  if (found === undefined || !VERSION.test(found) || (version !== undefined && found !== version)) throw new Error(`${version === undefined ? path : `Version ${version}`} does not run on this computer.`);
  return found;
}

/** A file beside the program. Windows starts only an .exe. */
const beside = (path: string, what: string): string => (path.endsWith('.exe') ? `${path.slice(0, -4)}.${what}.exe` : `${path}.${what}`);

/** A scanner for viruses holds a new file for a moment. */
function move(from: string, to: string): void {
  for (let tries = 0; ; tries++) {
    try {
      return renameSync(from, to);
    } catch (e) {
      if (SYSTEM !== 'windows' || tries === 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(reason(e))) throw e;
      Bun.sleepSync(100);
    }
  }
}

/** The files of programs that still ran when an update put them aside. */
function removeOld(path: string): void {
  const start = basename(beside(path, 'old-')).replace(/\.exe$/, '');
  for (const name of readdirSync(dirname(path))) {
    if (!name.startsWith(start) || !/^\d+(\.exe)?$/.test(name.slice(start.length))) continue;
    try {
      rmSync(join(dirname(path), name), { force: true });
    } catch {
      // It runs still. The next update removes it.
    }
  }
}

/** Windows renames a program that runs, but neither overwrites nor deletes it. For a moment there is none at `path`; a failure puts it back. */
export function swapRunning(fresh: string, path: string): void {
  const previous = beside(path, 'previous');
  const old = beside(path, `old-${Date.now()}`);
  const had = existsSync(previous);
  if (had) move(previous, old);
  try {
    move(path, previous);
    try {
      move(fresh, path);
    } catch (e) {
      move(previous, path);
      throw e;
    }
  } catch (e) {
    if (had) move(old, previous);
    throw e;
  }
  removeOld(path);
}

/** Puts `fresh` in the place of `path`, whose file stays as `previous`. One that runs goes on. Except in Windows there is a whole program at `path` at every moment. */
function swap(fresh: string, path: string, system: System = SYSTEM): void {
  if (system === 'windows') return swapRunning(fresh, path);
  const aside = beside(path, 'previous.new');
  rmSync(aside, { force: true });
  try {
    linkSync(path, aside);
  } catch {
    copyFileSync(path, aside); // a file system without hard links
  }
  renameSync(aside, beside(path, 'previous'));
  renameSync(fresh, path);
}

/** Runs `work` with the path of the program and of a new file beside it, which is gone afterwards. */
async function replacing(program: Program, work: (path: string, fresh: string) => Promise<void>): Promise<void> {
  const path = realpathSync(program.path);
  needWrite(path);
  const lock = await take(dirname(path), 'update');
  if (!lock) throw new Error('Another update is running. Wait for its end.');
  const fresh = beside(path, 'new');
  try {
    rmSync(fresh, { force: true });
    await work(path, fresh);
  } finally {
    for (const file of [fresh, beside(path, 'previous.new')]) rmSync(file, { force: true });
    lock.release();
  }
}

/** Written to the disk itself: after a power cut there must not be an empty file with this name. */
function write(path: string, data: Uint8Array, mode: number): void {
  try {
    const { bavail, bsize } = statfsSync(dirname(path));
    if (bavail * bsize < data.length) throw Object.assign(new Error(), { code: 'ENOSPC' });
    const fd = openSync(path, 'wx', 0o600);
    try {
      for (let at = 0; at < data.length;) at += writeSync(fd, data, at);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(path, mode);
  } catch (e) {
    if (reason(e) !== 'ENOSPC') throw e;
    throw new Error(`${dirname(path)} needs ${mb(data.length)} of free disk space.`);
  }
}

export async function update(program: Program): Promise<void> {
  const version = await latest(program);
  if (compare(version, program.version) <= 0) return console.log(`ad5m-emulator ${program.version} is up to date. The latest version is ${version}.`);
  await replacing(program, async (path, fresh) => {
    if (statSync(path).size > 0) {
      // An update that ran meanwhile, or while this program ran.
      const there = trial(path);
      if (compare(there, version) >= 0) return console.log(`ad5m-emulator ${there} is installed already. It runs from the next start on.`);
    }
    const from = `${program.releases}/download/v${version}/`;
    const get = (name: string, o: FetchBytesOptions) => fetchBytes(from + name, { retryAfterMs: program.retryAfterMs, onTrouble: (text) => text && progress.say(text), ...o });
    const sums = new TextDecoder().decode(await get(SUMS, {}).then((b) => b.slice(0, SUMS_BYTES)));
    const sha256 = sums.split('\n').map((line) => /^([0-9a-f]{64}) [ *](\S+)$/.exec(line)).find((m) => m?.[2] === program.asset)?.[1];
    if (sha256 === undefined) throw new Error(`Version ${version} has no program for this system yet.`);
    console.log(`Downloading ad5m-emulator ${version}`);
    const data = await get(program.asset, { sha256 });
    write(fresh, new Uint8Array(data), statSync(path).mode & 0o777 | 0o500);
    trial(fresh, version);
    swap(fresh, path);
    console.log(`Updated from ${program.version} to ${version}: ${path}\nPrinters stay. One that runs goes on with the old version until you end it.\nBack to the old version: ${program.command} update --rollback`);
  });
}

export async function rollback(program: Program): Promise<void> {
  await replacing(program, async (path, fresh) => {
    const previous = beside(path, 'previous');
    if (!existsSync(previous)) throw new Error(`There is no earlier version beside ${path}. An update puts it there.`);
    const version = trial(previous);
    try {
      linkSync(previous, fresh);
    } catch {
      copyFileSync(previous, fresh);
    }
    swap(fresh, path);
    console.log(`Back to version ${version}: ${path}\nThe other one is kept beside it. The same command returns to it.`);
  });
}

/** For `update --check`. */
export async function check(program: Program): Promise<void> {
  const version = await latest(program);
  console.log(compare(version, program.version) > 0 ? notice(program, version) : `ad5m-emulator ${program.version} is up to date. The latest version is ${version}.`);
}

const notice = ({ command, version }: Program, newer: string): string => `ad5m-emulator ${newer} is out, this is ${version}. Install it: ${command} update`;

/** Looks for a newer version now and every 6 hours, beside the work, and only tells. Whatever fails is silent. */
export class UpdateCheck {
  newer: string | null = null;

  /** `dir` keeps the last answer: another start within 6 hours takes it. */
  constructor(private readonly program: Program, private readonly dir: string, private readonly tell: (text: string) => void = (text) => progress.say(text)) {}

  start(every = CHECK_EVERY_MS): () => void {
    void this.look();
    const timer = setInterval(() => void this.look(), every);
    timer.unref();
    return () => clearInterval(timer);
  }

  async look(): Promise<void> {
    try {
      const stored = this.stored();
      const version = stored === undefined ? await this.ask() : stored;
      if (version === null || compare(version, this.program.version) <= 0 || version === this.newer) return;
      this.newer = version;
      this.tell(notice(this.program, version));
    } catch {
      // The printer does not need it.
    }
  }

  /** Null if there was no answer to keep, undefined if it is time to ask. */
  private stored(): string | null | undefined {
    const path = join(this.dir, STORED);
    if (!existsSync(path)) return undefined;
    let was: { asked?: unknown; latest?: unknown };
    try {
      was = JSON.parse(readFileSync(path, 'utf8')) as typeof was;
    } catch {
      return undefined;
    }
    const age = Date.now() - Number(was.asked);
    // The timer can be early by a moment. A clock that was set back makes a negative age.
    if (!(age >= 0 && age < CHECK_EVERY_MS - 60_000)) return undefined;
    return typeof was.latest === 'string' && VERSION.test(was.latest) ? was.latest : null;
  }

  private async ask(): Promise<string | null> {
    let version: string | null = null;
    try {
      version = await latest(this.program);
    } catch (e) {
      if (!(e instanceof AskedTooOften)) throw e;
    }
    mkdirSync(this.dir, { recursive: true });
    const part = join(this.dir, `${STORED}.${process.pid}.part`);
    try {
      writeFileSync(part, JSON.stringify({ asked: Date.now(), latest: version }));
      renameSync(part, join(this.dir, STORED));
    } catch {
      rmSync(part, { force: true });
    }
    return version;
  }
}
