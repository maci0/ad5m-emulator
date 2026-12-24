// The native QEMU for the program that is one file. QEMU is GPL-2.0-only as a
// whole and cannot be in that file, so the first start fetches it from the
// release that native-parts.json names. Each build lies in a directory named by
// its hash, so that two versions of the program do not disturb each other.
// SPDX-License-Identifier: GPL-2.0-or-later

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { PinnedFile } from '../web/src/disk/published.ts';

export const NATIVE_FILES = ['qemu-system-arm', 'qemu-img'] as const;
/** Says when a build was used last, by its own date. */
const USED = 'used';
/** That of the present version of the program, and that of the one before. */
const KEPT = 2;
const RUN_MS = 60_000;

/** Of one system. */
export interface NativeParts {
  release: string;
  files: Record<(typeof NATIVE_FILES)[number], PinnedFile>;
}

export const systemName = (platform: string = process.platform, arch: string = process.arch): string =>
  `${{ darwin: 'macos', win32: 'windows' }[platform] ?? platform}-${arch}`;
export const ending = (system: string): string => (system.startsWith('windows') ? '.exe' : '');
/** Name in the release. */
export const nativeAsset = (name: string, system: string): string => `${name}-${system}${ending(system)}`;

/** Systems whose files are announced in `text`, but not made yet: `files` is null. tools/verify/pin-native.ts fills them in, and no program is built before. */
export const openSystems = (text: string): string[] =>
  Object.entries(JSON.parse(text) as Record<string, { files: unknown }>).filter(([, { files }]) => files === null).map(([system]) => system);

/** What `text`, a native-parts.json, has for `system`. */
export function nativeParts(text: string, system: string): NativeParts | undefined {
  const parts = (JSON.parse(text) as Record<string, NativeParts | undefined>)[system];
  if (parts === undefined) return undefined;
  const pinned = (f: PinnedFile | undefined) => f !== undefined && Number.isSafeInteger(f.size) && f.size > 0 && /^[0-9a-f]{64}$/.test(f.sha256);
  if (!/^[A-Za-z0-9][\w.-]*$/.test(parts.release) || !NATIVE_FILES.every((name) => pinned(parts.files?.[name]))) throw new Error(`native-parts.json is damaged: ${system}`);
  return parts;
}

export const nativeDir = (dir: string, { files }: NativeParts): string =>
  join(dir, 'native', createHash('sha256').update(NATIVE_FILES.map((name) => files[name].sha256).join('\n')).digest('hex').slice(0, 12));

/**
 * qemu-system-arm in `dir`, with its qemu-img beside it. `get` puts the file of the release with that name and content
 * at `path`, unless it is there. Throws with words for the user if it does not run here.
 */
export async function getNative(parts: NativeParts, system: string, dir: string, get: (asset: string, want: PinnedFile, path: string) => Promise<unknown>): Promise<string> {
  const own = nativeDir(dir, parts);
  mkdirSync(own, { recursive: true });
  const paths = NATIVE_FILES.map((name) => join(own, name + ending(system)));
  for (const [i, name] of NATIVE_FILES.entries()) {
    await get(nativeAsset(name, system), parts.files[name], paths[i]!);
    chmodSync(paths[i]!, 0o755);
  }
  for (const path of paths) {
    let why = '';
    try {
      const run = Bun.spawnSync([path, '--version'], { stdout: 'ignore', stderr: 'pipe', timeout: RUN_MS });
      if (!run.success) why = run.stderr.toString().trim().split('\n')[0] || String(run.signalCode ?? `exit code ${run.exitCode}`);
    } catch (e) {
      why = e instanceof Error ? e.message : String(e);
    }
    if (why) throw new Error(`The native QEMU does not run on this computer: ${why}`);
  }
  writeFileSync(join(own, USED), '');
  tidyNative(dir, own);
  return paths[0]!;
}

/** Removes the builds that neither this version of the program nor the one before used last. Only files that getNative made go. */
export function tidyNative(dir: string, own: string): void {
  const all = join(dir, 'native');
  const used = (path: string) => (existsSync(join(path, USED)) ? statSync(join(path, USED)).mtimeMs : 0);
  const old = readdirSync(all).filter((name) => /^[0-9a-f]{12}$/.test(name)).map((name) => join(all, name)).filter((path) => path !== own)
    .sort((a, b) => used(b) - used(a)).slice(KEPT - 1);
  for (const path of old) {
    for (const name of NATIVE_FILES) for (const end of ['', '.exe']) for (const part of ['', '.part']) rmSync(join(path, name + end + part), { force: true });
    rmSync(join(path, USED), { force: true });
    try {
      rmdirSync(path);
    } catch {
      // Somebody put something there.
    }
  }
}

export const readNativeParts = (path: string, system: string): NativeParts | undefined => nativeParts(readFileSync(path, 'utf8'), system);
