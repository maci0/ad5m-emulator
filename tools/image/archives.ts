// Source archives: finding, loading and reading them.
// SPDX-License-Identifier: GPL-2.0-or-later

import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { sha256File } from './build-disk.ts';
import { byText } from './fsmap.ts';
import { writeAll } from './tar.ts';

export interface Source { url: string; file?: string; sha256?: string; /** The archive that a build script of ours makes this one from. */ from?: string; from_sha256?: string; path?: string }

/** A silent server is given up after this. */
const SILENCE_MS = 60_000;

export const nameOf = (source: Source): string => source.file ?? source.url.slice(source.url.lastIndexOf('/') + 1);

export const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/** The file with this name below the directories. Links to directories are followed at the first level only. */
export function findArchive(name: string, dirs: readonly string[]): string | null {
  const here = dirs.filter((d) => existsSync(d));
  const below = (dir: string): string[] => readdirSync(dir).sort(byText).map((n) => join(dir, n)).filter((p) => statSync(p, { throwIfNoEntry: false })?.isDirectory());
  function* deeper(dir: string): Generator<string> {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => byText(a.name, b.name))) {
      if (e.name === name) yield join(dir, name);
      if (e.isDirectory()) yield* deeper(join(dir, e.name));
    }
  }
  function* candidates(): Generator<string> {
    // Near the top first: a walk through an unpacked source tree is slow.
    for (const d of here) yield join(d, name);
    for (const d of here) for (const sub of below(d)) yield join(sub, name);
    for (const d of here) yield* deeper(d);
  }
  for (const path of candidates()) if (isFile(path)) return path;
  return null;
}

/** Loads an archive from its address if it is not there. A file with another SHA-256 is not kept. */
export async function download(source: Source, path: string): Promise<void> {
  if (isFile(path)) return;
  if (!source.url.startsWith('https://')) throw new Error(`${basename(path)}: ${source.url} is not https`);
  console.error(`downloading ${source.url}`);
  mkdirSync(dirname(path), { recursive: true });
  const part = `${path}.part`;
  const silence = new AbortController();
  const timer = setTimeout(() => silence.abort(new Error(`${source.url}: no data for ${SILENCE_MS / 1000} s`)), SILENCE_MS);
  const fd = openSync(part, 'w');
  try {
    const reply = await fetch(source.url, { signal: silence.signal });
    if (!reply.ok || !reply.body) throw new Error(`${source.url}: HTTP ${reply.status}`);
    for await (const piece of reply.body) {
      timer.refresh();
      writeAll(fd, piece);
    }
  } finally {
    clearTimeout(timer);
    closeSync(fd);
  }
  const digest = sha256File(part);
  if (digest !== source.sha256) {
    rmSync(part);
    throw new Error(`${source.url}: SHA-256 ${digest}, expected ${source.sha256}`);
  }
  renameSync(part, path);
}

export const decode = (raw: Buffer): string => {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    text = raw.toString('latin1');
  }
  return text.replaceAll('\r\n', '\n').replaceAll('\f', '\n');
};

/** Throws if `tar` is not GNU tar: others have no --occurrence. */
function needGnuTar(): void {
  const found = Bun.which('tar', { PATH: process.env.PATH ?? '' });
  const version = found ? Bun.spawnSync([found, '--version'], { timeout: 10_000 }).stdout.toString().split('\n')[0]! : '';
  if (!version.includes('GNU tar')) throw new Error(`GNU tar is needed to read source archives; tar in PATH is ${found ? `${found}: ${version || 'no version'}` : 'missing'}`);
}

/** The first file with each name below the top directory of a tar. GNU tar stops when it has them all. */
export async function readMembers(path: string, names: readonly string[]): Promise<Map<string, string>> {
  needGnuTar();
  const dir = mkdtempSync(join(tmpdir(), 'ad5m-members-'));
  try {
    const quoted = names.map((n) => `*/${n.replace(/[*?[\]\\]/g, '\\$&')}`);
    const tar = Bun.spawn(['tar', '-xf', path, '-C', dir, '--strip-components=1', '--occurrence=1', '--wildcards', '--no-wildcards-match-slash', '--', ...quoted], {
      stdout: 'ignore', stderr: 'pipe', env: { ...process.env, LC_ALL: 'C' },
    });
    const [said, status] = await Promise.all([new Response(tar.stderr).text(), tar.exited]);
    const missing = names.filter((n) => !isFile(join(dir, n)));
    if (missing.length || status !== 0) throw new Error(`${basename(path)}: no ${missing.join(', ')}\n${said.trim()}`);
    return new Map(names.map((n) => [n, decode(readFileSync(join(dir, n)))]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
