// Files and folders from a drop, folders with everything in them.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { StickFile } from '../disk/usb-stick';

/** Call it in the event itself: the browser empties the list after it. */
export async function filesOf(list: DataTransfer): Promise<StickFile[]> {
  const entries = [...list.items].map((i) => i.webkitGetAsEntry());
  const plain = [...list.files];
  // No entries: a browser without folders in a drop.
  if (!entries.some((e) => e !== null)) return plain.map((f) => ({ name: f.name, data: f, modified: new Date(f.lastModified) }));
  const out: StickFile[] = [];
  for (const e of entries) if (e) await walk(e, '', out);
  return out;
}

async function walk(entry: FileSystemEntry, path: string, out: StickFile[]): Promise<void> {
  const name = path + entry.name;
  if (isFile(entry)) {
    const f = await new Promise<File>((ok, no) => entry.file(ok, no));
    out.push({ name, data: f, modified: new Date(f.lastModified) });
  } else if (isFolder(entry)) {
    const reader = entry.createReader();
    // One call returns a part of the folder, the last one nothing.
    for (;;) {
      const part = await new Promise<FileSystemEntry[]>((ok, no) => reader.readEntries(ok, no));
      if (part.length === 0) break;
      for (const e of part) await walk(e, `${name}/`, out);
    }
  }
}

const isFile = (e: FileSystemEntry): e is FileSystemFileEntry => e.isFile;
const isFolder = (e: FileSystemEntry): e is FileSystemDirectoryEntry => e.isDirectory;
