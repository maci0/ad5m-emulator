// Pictures for the JPEG encoder, and how far a JPEG file is from its picture.
// SPDX-License-Identifier: GPL-2.0-or-later

import { decodePng, encodePng, type Picture } from '../lib/png.ts';
import { Random } from '../lib/random.ts';

const grey = (at: number): number => Math.min(255, Math.max(0, Math.round(at)));

/** Gradients, hard edges, flat areas and a noisy corner. */
export function picture(width: number, height: number, seed = 1): Picture {
  const random = new Random(seed);
  const rgb = new Uint8Array(3 * width * height);
  const noisy = Math.min(width, height) >> 2 & ~1;
  const inside = (x: number, y: number, left: number, top: number, right: number, bottom: number): boolean => x >= left && x < right && y >= top && y < bottom;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // From 0 to 255 over the picture.
      const [across, down] = [((x + 0.5) * 256) / width - 0.5, ((y + 0.5) * 256) / height - 0.5];
      let pixel = [down, 2 * Math.hypot(across - 128, down - 128), across].map(grey);
      if (inside(x, y, 0, 0, Math.floor(width / 3), Math.floor(height / 3))) pixel = [255, 255, 255];
      if (inside(x, y, width >> 3, height >> 3, width >> 2, height >> 2)) pixel = [0, 0, 0];
      if (inside(x, y, width - noisy, height - noisy, width, height)) pixel = [...random.randbytes(3)];
      rgb.set(pixel, 3 * (y * width + x));
    }
  }
  return { width, height, rgb };
}

/** Y, Cb and Cr of each pixel, as JFIF defines them. */
function planes({ rgb }: Picture): [Uint8Array, Uint8Array, Uint8Array] {
  const out = [0, 1, 2].map(() => new Uint8Array(rgb.length / 3)) as [Uint8Array, Uint8Array, Uint8Array];
  for (let i = 0; i < rgb.length / 3; i++) {
    const [r, g, b] = [rgb[3 * i]!, rgb[3 * i + 1]!, rgb[3 * i + 2]!];
    out[0][i] = grey(0.299 * r + 0.587 * g + 0.114 * b);
    out[1][i] = grey(128 - 0.168736 * r - 0.331264 * g + 0.5 * b);
    out[2][i] = grey(128 + 0.5 * r - 0.418688 * g - 0.081312 * b);
  }
  return out;
}

/** Four bytes per pixel, in the order of `order`; -1 is a zero. */
const packed = ({ rgb }: Picture, order: readonly number[]): Buffer => Buffer.from(Array.from({ length: (rgb.length / 3) * 4 }, (_, i) => (order[i % 4]! < 0 ? 0 : rgb[3 * (i >> 2) + order[i % 4]!]!)));

/** Blue, green, red, nothing. */
export const xrgb = (p: Picture): Buffer => packed(p, [2, 1, 0, -1]);
/** With red and blue the wrong way round. */
export const xbgr = (p: Picture): Buffer => packed(p, [0, 1, 2, -1]);

/** The luma, then Cb and Cr in turn, each the mean of 2 by 2 pixels. */
export function nv12(p: Picture): Buffer {
  const { width, height } = p;
  const [y, ...chroma] = planes(p);
  const half = Buffer.alloc((width * height) / 2);
  for (let i = 0; i < half.length; i++) {
    const [plane, at] = [chroma[i % 2]!, 2 * Math.floor(i / width) * width + (i % width & ~1)];
    half[i] = (plane[at]! + plane[at + 1]! + plane[at + width]! + plane[at + width + 1]! + 2) >> 2;
  }
  return Buffer.concat([y, half]);
}

/** Mean squared error of Y, Cb and Cr. */
async function errors(jpeg: Uint8Array, p: Picture): Promise<number[]> {
  const got = decodePng(await new Bun.Image(jpeg).png().bytes());
  if (got.width !== p.width || got.height !== p.height) throw new Error(`a picture of ${got.width} by ${got.height}`);
  const want = planes(p);
  return planes(got).map((plane, k) => plane.reduce((sum, v, i) => sum + (v - want[k]![i]!) ** 2, 0) / plane.length);
}

/** The quantisation tables of a JPEG file. */
export function tablesOf(jpeg: Uint8Array): Buffer[] {
  const file = Buffer.from(jpeg);
  const out: Buffer[] = [];
  // Marker, then the length of the rest; the scan is the last segment.
  for (let at = 2; file[at + 1] !== 0xda; at += 2 + file.readUInt16BE(at + 2)) if (file[at + 1] === 0xdb) out.push(file.subarray(at + 4, at + 2 + file.readUInt16BE(at + 2)));
  return out;
}

/**
 * How far `jpeg` is over the limit in Y, Cb and Cr: `factor` times the error of
 * the encoder of Bun with the same tables, and 0.1. That is libjpeg-turbo, whose
 * tables for `quality` are those of the standard, and 4:2:0.
 */
export async function excess(jpeg: Uint8Array, p: Picture, quality: number, factor = 1.1): Promise<number[]> {
  const reference = await new Bun.Image(encodePng(p)).jpeg({ quality }).bytes();
  const best = await errors(reference, p);
  if (!Bun.deepEquals(tablesOf(jpeg), tablesOf(reference))) throw new Error('the reference has other quantisation tables');
  return (await errors(jpeg, p)).map((e, i) => e - best[i]! * factor - 0.1);
}
