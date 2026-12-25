// PNG pictures with 8 bits per channel (https://www.w3.org/TR/png-3/).
// SPDX-License-Identifier: GPL-2.0-or-later

import { crc32, deflateSync, inflateSync } from 'node:zlib';

export interface Picture {
  width: number;
  height: number;
  /** Red, green and blue of each pixel, row by row from the top. */
  rgb: Uint8Array;
}

const SIGNATURE = Buffer.from('\x89PNG\r\n\x1a\n', 'latin1');

function be32(...values: number[]): Buffer {
  const out = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => out.writeUInt32BE(v, 4 * i));
  return out;
}

function chunk(kind: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(kind), data]);
  return Buffer.concat([be32(data.length), body, be32(crc32(body))]);
}

export function encodePng({ width, height, rgb }: Picture): Buffer {
  const rows = Array.from({ length: height }, (_, y) => [Buffer.alloc(1), rgb.subarray(3 * width * y, 3 * width * (y + 1))]);
  return Buffer.concat([
    SIGNATURE, chunk('IHDR', Buffer.concat([be32(width, height), Buffer.from([8, 2, 0, 0, 0])])),
    chunk('IDAT', deflateSync(Buffer.concat(rows.flat()))), chunk('IEND', new Uint8Array()),
  ]);
}

/** RGB, or RGBA without its alpha; not interlaced. */
export function decodePng(data: Uint8Array): Picture {
  const file = Buffer.from(data);
  if (!file.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG file');
  const parts: Buffer[] = [];
  let head: Buffer | undefined;
  for (let at = 8; at < file.length; ) {
    const [size, kind] = [file.readUInt32BE(at), file.toString('latin1', at + 4, at + 8)];
    const body = file.subarray(at + 8, at + 8 + size);
    if (kind === 'IHDR') head = body;
    if (kind === 'IDAT') parts.push(body);
    at += 12 + size;
  }
  if (!head || head[8] !== 8 || (head[9] !== 2 && head[9] !== 6) || head[12] !== 0) throw new Error(`PNG format ${head?.toString('hex')}`);
  const [width, height, channels] = [head.readUInt32BE(0), head.readUInt32BE(4), head[9] === 2 ? 3 : 4];
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(parts));
  if (raw.length !== height * (stride + 1)) throw new Error('PNG with too little or too much data');
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    if (filter > 4) throw new Error(`PNG filter ${filter}`);
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const left = x >= channels ? pixels[at - channels]! : 0;
      const up = y ? pixels[at - stride]! : 0;
      const corner = y && x >= channels ? pixels[at - stride - channels]! : 0;
      // Paeth: the neighbour that is closest to left + up - corner.
      const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner;
      pixels[at] = raw[y * (stride + 1) + 1 + x]! + [0, left, up, (left + up) >> 1, paeth][filter]!;
    }
  }
  return { width, height, rgb: channels === 3 ? pixels : pixels.filter((_, i) => i % 4 !== 3) };
}
