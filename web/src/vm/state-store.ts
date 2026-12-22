// Keeps one saved machine in the origin private file system, compressed.
// SPDX-License-Identifier: GPL-2.0-or-later

const DIRECTORY = 'ad5m-vm';

/**
 * Name for a saved machine. QEMU can only load a state into the same build
 * with the same arguments, so both go into the key.
 */
export async function stateKey(moduleUrl: string, args: readonly string[]): Promise<string> {
  const wasm = await fetch(moduleUrl.replace(/\.js$/, '.wasm'), { method: 'HEAD' });
  const id = [wasm.headers.get('ETag') ?? wasm.headers.get('Last-Modified') ?? '',
    wasm.headers.get('Content-Length') ?? '', ...args].join('\0');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
  return [...new Uint8Array(hash).subarray(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const directory = async () =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create: true });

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
