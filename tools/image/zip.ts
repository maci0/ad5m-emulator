// Files of a zip archive, by its central directory. APPNOTE.TXT, 4.3 and 4.4.
// SPDX-License-Identifier: GPL-2.0-or-later

import { crc32, inflateRawSync } from 'node:zlib';

export interface ZipFile {
  name: string;
  /** st_mode of the Unix that made the archive, or 0. */
  mode: number;
  data: Buffer;
}

export const isZip = (data: Buffer): boolean => data.toString('latin1', 0, 4) === 'PK\x03\x04';

/** Without the directories. Neither zip64 nor encryption. */
export function readZip(zip: Buffer): ZipFile[] {
  const files: ZipFile[] = [];
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0 || end + 22 > zip.length) throw new Error('zip: no list of entries');
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('zip: damaged list of entries');
    const [method, sum, packed, size] = [zip.readUInt16LE(at + 10), zip.readUInt32LE(at + 16), zip.readUInt32LE(at + 20), zip.readUInt32LE(at + 24)];
    const [nameLength, extra, comment] = [zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32)];
    const mode = zip.readUInt16LE(at + 40);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extra + comment;
    if (name.endsWith('/')) continue;
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(start, start + packed);
    if (method !== 0 && method !== 8) throw new Error(`zip: ${name}: method ${method}`);
    const data = method ? inflateRawSync(raw) : raw;
    if (data.length !== size || crc32(data) !== sum) throw new Error(`zip: ${name} is damaged`);
    files.push({ name, mode, data });
  }
  return files;
}
