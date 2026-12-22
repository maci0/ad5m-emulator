// Keeps the records of the print on the bed beside a saved machine, because
// the machine itself only reports new plastic.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TimedRecords } from '../scene/timeline';

// Other projects can share the origin (github.io), so the name is specific.
const DIRECTORY = 'ad5m-emulator-print';
const FILE = 'plastic.gz';
/** Count and padding, then tEnd, f32 and meta. */
const HEAD = 8;
const RECORD = 8 + 24 + 4;

export function pack({ count, tEnd, f32, meta }: TimedRecords): Blob {
  return new Blob([new Uint32Array([count, 0]), tEnd.slice(0, count), f32.slice(0, count * 6), meta.slice(0, count)]);
}

/** null if the data is not complete. */
export function unpack(data: ArrayBuffer): TimedRecords | null {
  if (data.byteLength < HEAD) return null;
  const count = new Uint32Array(data, 0, 1)[0]!;
  if (count === 0 || data.byteLength !== HEAD + count * RECORD) return null;
  return {
    count,
    tEnd: new Float64Array(data, HEAD, count),
    f32: new Float32Array(data, HEAD + count * 8, count * 6),
    meta: new Uint32Array(data, HEAD + count * 32, count),
  };
}

/** Replaces the earlier print; null removes it. Returns the stored size. */
export async function storePlastic(print: TimedRecords | null): Promise<number> {
  await dropPlastic();
  if (!print) return 0;
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create: true });
  const file = await dir.getFileHandle(FILE, { create: true });
  await pack(print).stream().pipeThrough(new CompressionStream('gzip')).pipeTo(await file.createWritable());
  return (await file.getFile()).size;
}

export async function loadPlastic(): Promise<TimedRecords | null> {
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY);
    const file = await (await dir.getFileHandle(FILE)).getFile();
    return unpack(await new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  } catch {
    return null;
  }
}

export async function dropPlastic(): Promise<void> {
  await (await navigator.storage.getDirectory()).removeEntry(DIRECTORY, { recursive: true }).catch(() => {});
}
