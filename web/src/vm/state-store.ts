// Keeps one saved machine in the origin private file system, compressed.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Moment } from '../disk/changes';
import type { Input } from '../twin/command-ring';
import type { Obstacle } from '../twin/wasm-backend';

const DIRECTORY = 'ad5m-vm';

/** What a saved machine goes with. */
export interface StateNote {
  /** The printer's clock at power on, ms. The machine must be started with the same. */
  startTime: number;
  /** The disk in disk-store.ts and its state at that moment. null: the machine holds what it wrote. */
  disk: { id: string; moment: Moment } | null;
  /** See WasmBackend.history(). */
  history: readonly Input[] | Obstacle;
}

/** SHA-256. */
export const hex = async (data: BufferSource) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** A file of the emulator. The browser's own words for a dead connection do not say what is missing. */
export async function emulatorFile(url: string, signal?: AbortSignal): Promise<Response> {
  const res = await fetch(url, signal ? { signal } : {}).catch((e: unknown) => {
    if (signal?.aborted) throw e;
    throw new Error(`The emulator could not be loaded: ${e instanceof Error ? e.message : String(e)}`);
  });
  if (!res.ok) throw new Error(`The emulator could not be loaded: HTTP ${res.status} for ${new URL(res.url).pathname}`);
  return res;
}

/**
 * Name for a saved machine. QEMU can only load a state into the same build
 * with the same arguments, so both go into the key. The build is known by its
 * content: an ETag may change with every deployment.
 */
export async function stateKey(moduleUrl: string, args: readonly string[]): Promise<string> {
  const wasm = await emulatorFile(moduleUrl.replace(/\.js$/, '.wasm'));
  return keyOf(await hex(await wasm.arrayBuffer()), args);
}

/** The same for a .wasm whose SHA-256 is known. */
export async function keyOf(wasm: string, args: readonly string[]): Promise<string> {
  return (await hex(new TextEncoder().encode([wasm, ...args].join('\0')))).slice(0, 24);
}

/** A private window, or a browser set to store nothing. */
export class StorageRefused extends Error {
  constructor(cause?: unknown) {
    super('This browser window does not let the page store anything. A normal window does.', { cause });
  }
}

async function directory(): Promise<FileSystemDirectoryHandle> {
  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch (e) {
    throw new StorageRefused(e);
  }
  return root.getDirectoryHandle(DIRECTORY, { create: true });
}

/** Replaces every earlier state. Returns the stored size. */
export async function storeState(key: string, state: Uint8Array, note: StateNote): Promise<number> {
  const dir = await directory();
  for await (const name of dir.keys()) await dir.removeEntry(name);
  const part = await dir.getFileHandle(`${key}.part`, { create: true });
  const out = await part.createWritable();
  await new Blob([state as Uint8Array<ArrayBuffer>]).stream()
    .pipeThrough(new CompressionStream('gzip')).pipeTo(out);
  // A marker, because not every browser can rename: without it the file is incomplete.
  const ok = await (await dir.getFileHandle(`${key}.ok`, { create: true })).createWritable();
  await ok.write(noteText(note));
  await ok.close();
  return (await part.getFile()).size;
}

export async function loadState(key: string): Promise<{ state: Uint8Array; note: StateNote } | null> {
  try {
    const dir = await directory();
    const note = readNote(await (await (await dir.getFileHandle(`${key}.ok`)).getFile()).text());
    if (!note) return null;
    const file = await (await dir.getFileHandle(`${key}.part`)).getFile();
    return { note, state: new Uint8Array(await new Response(
      file.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()) };
  } catch {
    return null;
  }
}

/** The note of the machine that is kept, whatever build and disk it belongs to. */
export async function keptState(): Promise<StateNote | null> {
  try {
    const dir = await directory();
    for await (const name of dir.keys()) {
      if (name.endsWith('.ok')) return readNote(await (await (await dir.getFileHandle(name)).getFile()).text());
    }
  } catch {
    // None, or refused.
  }
  return null;
}

/** JSON with the times of the inputs as text: they are longer than a number. */
export const noteText = (n: StateNote): string => JSON.stringify(n, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v));

function readHistory(v: unknown): StateNote['history'] | null {
  if (v === 'disk' || v === 'stick' || v === 'restart') return v;
  if (!Array.isArray(v)) return null;
  const word = (w: unknown): w is number => typeof w === 'number' && Number.isInteger(w) && w >= 0 && w <= 0xffffffff;
  const out: Input[] = [];
  for (const i of v as ({ at?: unknown; op?: unknown; words?: unknown } | null)[]) {
    if (typeof i?.at !== 'string' || !/^\d{1,18}$/.test(i.at) || !word(i.op) || !Array.isArray(i.words) || !i.words.every(word)) return null;
    out.push({ at: BigInt(i.at), op: i.op, words: i.words });
  }
  return out;
}

/** null for the note of an earlier version of this page. */
export function readNote(text: string): StateNote | null {
  try {
    const v = JSON.parse(text) as { startTime?: unknown; history?: unknown; disk?: { id?: unknown; moment?: { at?: unknown; sum?: unknown } } | null } | null;
    if (typeof v?.startTime !== 'number' || !Number.isFinite(v.startTime)) return null;
    const history = readHistory(v.history);
    if (!history) return null;
    if (v.disk === null) return { startTime: v.startTime, disk: null, history };
    const id = v.disk?.id;
    const at = v.disk?.moment?.at;
    const sum = v.disk?.moment?.sum;
    if (typeof id !== 'string' || typeof at !== 'number' || typeof sum !== 'number') return null;
    return { startTime: v.startTime, disk: { id, moment: { at, sum } }, history };
  } catch {
    return null;
  }
}

export async function dropState(): Promise<void> {
  await (await navigator.storage.getDirectory()).removeEntry(DIRECTORY, { recursive: true }).catch(() => {});
}
