// Small prints with previews in the three formats the stock UI lists.
//
// The content is our own: a two-layer 20 mm square and a drawn preview. The
// layout of each format follows what firmwareExe parses (ad5m-decomp
// docs/reverse-engineering/stock-ui/firmwareexe-local-print-api.md) and, for
// .gx, the header of the stock test print: "xgcode 1.0\n\0", then little-endian
// offsets of the preview (58) and the G-code, print time in seconds, filament in
// mm, and an 80 by 60 BMP.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { run, UsageError } from '../../tools/image/args.ts';
import { encodePng } from '../lib/png.ts';

type Rgb = readonly [number, number, number];

/** A number of `size` bytes. */
const le = (size: number, ...values: number[]): Buffer => Buffer.concat(values.map((v) => {
  const out = Buffer.alloc(size);
  out.writeUIntLE(v, 0, size);
  return out;
}));

/** Rows of a coloured disc on dark grey. */
const picture = (width: number, height: number, rgb: Rgb): Rgb[][] =>
  Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => ((x - width / 2) ** 2 + (y - height / 2) ** 2 < (height * 0.4) ** 2 ? rgb : [48, 48, 48])));

const png = (width: number, height: number, rgb: Rgb): Buffer => encodePng({ width, height, rgb: Buffer.from(picture(width, height, rgb).flat(2)) });

function bmp(width: number, height: number, rgb: Rgb): Buffer {
  const pad = Array<number>(-(width * 3) & 3).fill(0);
  const data = Buffer.from(picture(width, height, rgb).reverse().flatMap((row) => [...row.flatMap(([r, g, b]) => [b, g, r]), ...pad]));
  return Buffer.concat([
    Buffer.from('BM'), le(4, 54 + data.length, 0, 54), le(4, 40, width, height), le(2, 1, 24), le(4, 0, data.length, 2835, 2835, 0, 0), data,
  ]);
}

function thumbnail(width: number, height: number, rgb: Rgb): string {
  const text = png(width, height, rgb).toString('base64');
  return [`; thumbnail begin ${width}x${height} ${text.length}`, ...text.match(/.{1,78}/g)!.map((line) => `; ${line}`), '; thumbnail end', ''].join('\n');
}

function gcode(preview = '', padding = 0): Buffer {
  const out = [
    '; HEADER_BLOCK_START', '; total layer number: 2', '; HEADER_BLOCK_END', preview, 'M140 S50', 'M104 S200', 'M190 S50', 'M109 S200', 'G28', 'G90', 'M82', 'G92 E0',
  ];
  let e = 0;
  for (const z of ['0.2', '0.4']) {
    out.push(';LAYER_CHANGE', `;Z:${z}`, `G1 Z${z} F600`, 'G1 X-10 Y-10 F9000');
    for (const [x, y] of [[10, -10], [10, 10], [-10, 10], [-10, -10]]) out.push(`G1 X${x} Y${y} E${(e += 0.67).toFixed(2)} F1800`);
  }
  out.push('M104 S0', 'M140 S0', '; estimated printing time (normal mode) = 1m 0s', '; filament used [mm] = 5.36', '');
  // Bulk for the removal test; the printer reads comments and skips them.
  return Buffer.from(`${out.join('\n')}\n${`; ${'-'.repeat(77)}\n`.repeat(Math.floor(padding / 80))}`);
}

function gx(rgb: Rgb): Buffer {
  const preview = bmp(80, 60, rgb);
  const start = 58 + preview.length;
  const head = Buffer.alloc(58, 0xff);
  Buffer.concat([Buffer.from('xgcode 1.0\n\0\0\0\0\0'), le(4, 58, start, start, 60, 5, 0), le(2, 1, 200, 0, 3, 100, 50, 200, 200), le(1, 1)]).copy(head);
  return Buffer.concat([head, preview, gcode()]);
}

/** PKWARE's APPNOTE.TXT, 4.3: local headers, the directory and its end. */
function zip(files: Record<string, Uint8Array | string>): Buffer {
  const [parts, directory]: [Buffer[], Buffer[]] = [[], []];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const packed = deflateRawSync(data);
    // Flags, method deflate, time, date (1980-01-01)
    const about = Buffer.concat([le(2, 0, 8, 0, 0x21), le(4, crc32(data), packed.length, data.length), le(2, name.length, 0)]);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), le(2, 20), about, Buffer.from(name), packed]);
    directory.push(Buffer.concat([Buffer.from('PK\x01\x02'), le(2, 20, 20), about, le(2, 0, 0, 0), le(4, 0, at), Buffer.from(name)]));
    parts.push(local);
    at += local.length;
  }
  const list = Buffer.concat(directory);
  return Buffer.concat([...parts, list, Buffer.from('PK\x05\x06'), le(2, 0, 0, parts.length, parts.length), le(4, list.length, at), le(2, 0)]);
}

const threeMf = (rgb: Rgb): Buffer =>
  zip({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="gcode" ContentType="text/x.gcode"/><Default Extension="png" ContentType="image/png"/></Types>',
    'Metadata/model_settings.config': `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="gcode_file" value="Metadata/plate_1.gcode"/>
    <metadata key="thumbnail_file" value="Metadata/plate_1.png"/>
  </plate>
</config>
`,
    'Metadata/plate_1.gcode': gcode(thumbnail(140, 110, rgb)),
    'Metadata/plate_1.png': png(256, 256, rgb),
  });

await run('usage: bun tests/usb/prints.ts OUT_DIR', ([out]) => {
  if (!out) throw new UsageError('OUT_DIR is needed');
  mkdirSync(out, { recursive: true });
  const files = {
    'green.gx': gx([60, 200, 90]),
    'orange square.gcode': gcode(thumbnail(140, 110, [240, 140, 40])),
    'blue.3mf': threeMf([60, 120, 240]),
    'large.gcode': gcode(thumbnail(140, 110, [220, 60, 60]), 40 << 20),
  };
  for (const [name, data] of Object.entries(files)) writeFileSync(join(out, name), data);
  return 0;
});
