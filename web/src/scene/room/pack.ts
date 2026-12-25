#!/usr/bin/env bun
// Makes the pictures of the room from the two originals of Poly Haven (CC0).
//
//     bun web/src/scene/room/pack.ts DIR [OUT]
//
// DIR holds brown_photostudio_02_4k.hdr and silver_oak_veneer_01_diff_2k.jpg.
// Addresses and hashes are below; the script does not load them itself.
// The photograph is put slightly out of focus, as a camera focused on the
// machine would show it. Values are the root (2.2) of light, 1 for PEAK.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from "node:fs";
import { join } from "node:path";

// https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/4k/brown_photostudio_02_4k.hdr
const PHOTO = ["brown_photostudio_02_4k.hdr", "368251c254a47dc7aaf532a515c0bd9ad3708ce5a3c5bb520b1628bcb9a37bc0"] as const;
// https://polyhaven.com/a/silver_oak_veneer_01, map "Diffuse", 2K, JPG
const WOOD = ["silver_oak_veneer_01_diff_2k.jpg", "a43f1836239a8f4e0d757c8172be43a22c79875cf2d26896d4645f4383f4087b"] as const;
/** As in room.ts. */
const PEAK = 2;
/** Of the blur, pixels of the original. Its width is 4096. */
const SIGMA = 5;

/** Linear light, three values per pixel, rows from the top. */
export interface Light { width: number; height: number; data: Float32Array }

/** Radiance RGBE with run lengths, to linear light of at most `most`. */
export function readHdr(file: Buffer, most = Infinity): Light {
  const head = file.indexOf("\n\n");
  const end = file.indexOf("\n", head + 2);
  const size = /^-Y (\d+) \+X (\d+)$/.exec(file.toString("latin1", head + 2, end));
  if (file.toString("latin1", 0, 10) !== "#?RADIANCE" || !size) throw new Error("not a Radiance picture");
  const [height, width] = [Number(size[1]), Number(size[2])];
  const data = new Float32Array(width * height * 3);
  const row = new Uint8Array(width * 4);
  let at = end + 1;
  for (let y = 0; y < height; y++) {
    if (file.readUInt16BE(at) !== 0x0202 || file.readUInt16BE(at + 2) !== width) throw new Error(`row ${y} is not packed as expected`);
    at += 4;
    for (let c = 0; c < 4; c++) {
      for (let x = c * width; x < (c + 1) * width; ) {
        const n = file[at++]!;
        if (n > 128) {
          row.fill(file[at++]!, x, (x += n - 128));
        } else {
          row.set(file.subarray(at, at + n), x);
          x += n;
          at += n;
        }
      }
    }
    for (let x = 0; x < width; x++) {
      const scale = 2 ** (row[3 * width + x]! - 136);
      for (let c = 0; c < 3; c++) data[(y * width + x) * 3 + c] = Math.min(row[c * width + x]! * scale, most);
    }
  }
  return { width, height, data };
}

/** Row or column `i` of `n`: round about the vertical; at the poles the edge is mirrored. */
const wrapped = (i: number, n: number): number => (i + n) % n;
const mirrored = (i: number, n: number): number => (i < 0 ? -i : i >= n ? 2 * n - 2 - i : i);

/** `out` gets the weighted sum of rows of `from`, `length` values each. */
function addRow(out: Float32Array, to: number, from: Float32Array, start: number, length: number, share: number): void {
  for (let i = 0; i < length; i++) out[to + i]! += Math.fround(share * from[start + i]!);
}

export function blurred({ width, height, data }: Light, sigma: number, across: boolean): Light {
  const n = Math.ceil(3 * sigma);
  const shares = Array.from({ length: 2 * n + 1 }, (_, i) => Math.exp(-0.5 * ((i - n) / sigma) ** 2));
  const sum = shares.reduce((a, b) => a + b);
  const out = new Float32Array(data.length);
  shares.forEach((share, i) => {
    const part = Math.fround(share / sum);
    const by = i - n;
    if (!across) {
      for (let y = 0; y < height; y++) addRow(out, y * width * 3, data, mirrored(y + by, height) * width * 3, width * 3, part);
      return;
    }
    // Two pieces per row: up to the seam, and behind it.
    const first = wrapped(by, width);
    for (let at = 0; at < data.length; at += width * 3) {
      addRow(out, at, data, at + first * 3, (width - first) * 3, part);
      addRow(out, at + (width - first) * 3, data, at, first * 3, part);
    }
  });
  return { width, height, data: out };
}

/** Lanczos with three lobes: for each of `to` values, the values of `from` that it is made of. */
function lanczos(from: number, to: number): { start: number; weights: number[] }[] {
  const scale = from / to;
  const wide = Math.max(scale, 1);
  const sinc = (x: number): number => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
  return Array.from({ length: to }, (_, i) => {
    const middle = (i + 0.5) * scale;
    const start = Math.max(0, Math.floor(middle - 3 * wide + 0.5));
    const end = Math.min(from, Math.floor(middle + 3 * wide + 0.5));
    const weights = Array.from({ length: end - start }, (_, k) => {
      const x = (start + k + 0.5 - middle) / wide;
      return x >= -3 && x < 3 ? sinc(x) * sinc(x / 3) : 0;
    });
    const sum = weights.reduce((a, b) => a + b, 0);
    return { start, weights: weights.map((w) => w / sum) };
  });
}

export function sized({ width, height, data }: Light, w: number, h: number): Light {
  const narrow = new Float32Array(w * height * 3);
  lanczos(width, w).forEach(({ start, weights }, x) => {
    for (let y = 0; y < height; y++) {
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let k = 0; k < weights.length; k++) sum += data[(y * width + start + k) * 3 + c]! * weights[k]!;
        narrow[(y * w + x) * 3 + c] = sum;
      }
    }
  });
  const out = new Float32Array(w * h * 3);
  lanczos(height, h).forEach(({ start, weights }, y) => {
    for (let x = 0; x < w * 3; x++) {
      let sum = 0;
      for (let k = 0; k < weights.length; k++) sum += narrow[(start + k) * w * 3 + x]! * weights[k]!;
      out[y * w * 3 + x] = sum;
    }
  });
  return { width: w, height: h, data: out };
}

/** A BMP with 24 bits per pixel, which Bun.Image reads. */
export function picture({ width, height, data }: Light): Buffer {
  const row = Math.ceil((width * 3) / 4) * 4;
  const bmp = Buffer.alloc(54 + row * height);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(-height, 22); // rows from the top
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width * 3; x++) {
      const light = Math.min(Math.max(data[y * width * 3 + x]! / PEAK, 0), 1);
      bmp[54 + y * row + x + 2 - 2 * (x % 3)] = Math.floor(light ** (1 / 2.2) * 255 + 0.5);
    }
  }
  return bmp;
}

export function room(photo: Light): { backdrop: Light; first: Light } {
  const down = blurred(photo, SIGMA, false);
  const [near, far] = [blurred(down, SIGMA, true), blurred(down, 3 * SIGMA, true)];
  const row = photo.width * 3;
  const soft = near.data.map((value, i) => {
    // A row near a pole is short: more pixels across for the same angle.
    const latitude = Math.sin(((Math.floor(i / row) + 0.5) / photo.height) * Math.PI);
    const wide = Math.min(Math.max((1 / Math.max(latitude, 0.2) - 1) / 2, 0), 1);
    return value * (1 - wide) + far.data[i]! * wide;
  });
  return { backdrop: sized({ ...photo, data: soft }, 3072, 1536), first: sized(photo, 128, 64) };
}

if (import.meta.main) {
  const [dir, out = import.meta.dir] = process.argv.slice(2);
  if (!dir) {
    console.error("usage: bun web/src/scene/room/pack.ts DIR [OUT]");
    process.exit(2);
  }
  const original = ([name, sha256]: readonly [string, string]): Buffer => {
    const data = readFileSync(join(dir, name));
    if (new Bun.CryptoHasher("sha256").update(data).digest("hex") !== sha256) throw new Error(`${name} is not the file this was written for`);
    return data;
  };
  const save = async (image: Buffer, name: string, quality: number): Promise<void> => {
    await Bun.write(join(out, name), await new Bun.Image(image).webp({ quality }).bytes());
  };
  // Lamps and sky stop at twice what the picture holds: more would spread over the frames of the window.
  const { backdrop, first } = room(readHdr(original(PHOTO), 2 * PEAK));
  await save(picture(backdrop), "brown-photostudio-02.webp", 95);
  await save(picture(first), "first.webp", 80);
  await save(original(WOOD), "silver-oak-veneer-01.webp", 70);
}
