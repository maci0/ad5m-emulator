// Keeps one saved machine in the origin private file system, compressed.
// SPDX-License-Identifier: GPL-2.0-or-later

const DIRECTORY = 'ad5m-vm';

const hex = async (data: BufferSource) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Name for a saved machine. QEMU can only load a state into the same build
 * with the same arguments, so both go into the key. The build is known by its
 * content: an ETag may change with every deployment.
 */
export async function stateKey(moduleUrl: string, args: readonly string[]): Promise<string> {
  const wasm = await fetch(moduleUrl.replace(/\.js$/, '.wasm'));
  if (!wasm.ok) throw new Error(`HTTP ${wasm.status} loading QEMU`);
  const id = [await hex(await wasm.arrayBuffer()), ...args].join('\0');
  return (await hex(new TextEncoder().encode(id))).slice(0, 24);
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
export async function storeState(key: string, state: Uint8Array): Promise<number> {
  const dir = await directory();
  for await (const name of dir.keys()) await dir.removeEntry(name);
  const part = await dir.getFileHandle(`${key}.part`, { create: true });
  const out = await part.createWritable();
  await new Blob([state as Uint8Array<ArrayBuffer>]).stream()
    .pipeThrough(new CompressionStream('gzip')).pipeTo(out);
  // A marker, because not every browser can rename: without it the file is incomplete.
  await (await dir.getFileHandle(`${key}.ok`, { create: true })).createWritable().then((w) => w.close());
  return (await part.getFile()).size;
}

export async function loadState(key: string): Promise<Uint8Array | null> {
  try {
    const dir = await directory();
    await dir.getFileHandle(`${key}.ok`);
    const file = await (await dir.getFileHandle(`${key}.part`)).getFile();
    return new Uint8Array(await new Response(
      file.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  } catch {
    return null;
  }
}

export async function dropState(): Promise<void> {
  await (await navigator.storage.getDirectory()).removeEntry(DIRECTORY, { recursive: true }).catch(() => {});
}
