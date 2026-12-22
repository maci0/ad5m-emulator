#!/usr/bin/env bun
// Checks a recording for identity data and gaps before it is published, and
// writes every distinct picture so that a person can look at it.
//
// Usage: bun tools/bridge/inspect-trace.ts TRACE_DIR OUT_DIR [--private FILE]
//        [--still-s 0] [--gap-s 0.25]
//
//   --private FILE  values that must not occur, one per line (serial, names,
//                   codes of the unit the image was built from). Never printed.
//   --still-s N     skip pictures shown for less than N virtual seconds
//   --gap-s N       longest time allowed between two states, virtual seconds
//
// Searched: the manifest, every decompressed chunk, the console text and UART
// bytes joined across records, and the text tesseract reads in the pictures.
// Exit codes: 0 nothing found, 1 a finding, 2 bad usage.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { crc32, deflateSync, gunzipSync } from 'node:zlib';
import { AD5M_FB_HEIGHT as H, AD5M_FB_WIDTH as W } from '../../web/src/twin/layout.gen.ts';
import { decodeTraceChunk } from '../../web/src/twin/replay-codec.ts';
import type { TraceManifest } from '../../web/src/twin/trace-records.ts';
import { drawRect } from '../../web/src/twin/screen-codec.ts';

/** Identity of tools/image/build_disk.py. */
const NEUTRAL = ['AD5MTWIN0001', 'AD5M Twin', '02:ad:5e:00:00:01', 'ad5m-twin'];

const { values, positionals } = parseArgs({ allowPositionals: true, options: { private: { type: 'string' }, 'still-s': { type: 'string', default: '0' }, 'gap-s': { type: 'string', default: '0.25' } } });
const stillS = Number(values['still-s']);
const gapS = Number(values['gap-s']);
const [dir, out] = positionals;
if (!dir || !out || !(gapS > 0)) {
  console.error('Usage: inspect-trace.ts TRACE_DIR OUT_DIR [--private FILE] [--still-s 0] [--gap-s 0.25]');
  process.exit(2);
}
mkdirSync(out, { recursive: true });

function png(rgba: Uint8ClampedArray): Uint8Array {
  const part = (type: string, data: Uint8Array) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, 'latin1');
    b.set(data, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(W, 0);
  head.writeUInt32BE(H, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc(H * (1 + W * 4));
  for (let y = 0; y < H; y++) rows.set(rgba.subarray(y * W * 4, (y + 1) * W * 4), y * (1 + W * 4) + 1);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(rows)), part('IEND', Buffer.alloc(0))]);
}

const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as TraceManifest;
const texts = new Map<string, string>([['manifest', JSON.stringify(manifest)]]);
const add = (name: string, text: string) => texts.set(name, (texts.get(name) ?? '') + text);
const fb = new Uint8ClampedArray(W * H * 4);
const seen = new Map<number | bigint, string>();
let pictures = 0;
let since = 0;
let shown = 0;
let longestGap = 0;
let findings = 0;

function still(until: number): void {
  if (pictures === 0 || until - since < stillS) return;
  const hash = Bun.hash(fb);
  if (!seen.has(hash)) {
    const file = `${since.toFixed(3).padStart(8, '0')}.png`;
    writeFileSync(join(out!, file), png(fb));
    seen.set(hash, file);
  }
}

for (const c of manifest.chunks) {
  const raw = gunzipSync(readFileSync(join(dir, c.file)));
  add(`chunk ${c.file}`, raw.toString('latin1'));
  const d = decodeTraceChunk(new Uint8Array(raw).buffer);
  for (const b of d.consoleBytes) add('console', Buffer.from(b).toString('latin1'));
  for (const u of d.uart) add(`uart${u.port} ${u.dir === 0 ? 'out' : 'in'}`, String.fromCharCode(u.byte));
  let rects = 0;
  d.snapshots.forEach((s, i) => {
    const gap = Number(s.vtimeNs) / 1e9 - shown;
    if (gap < 0 || gap > gapS) {
      findings++;
      console.log(`FOUND ${gap < 0 ? 'time running backwards' : 'gap'} of ${gap.toFixed(3)} s after ${shown.toFixed(3)} s`);
    }
    longestGap = Math.max(longestGap, gap);
    shown = Number(s.vtimeNs) / 1e9;
    const upTo = d.marks[i]!.fbRects;
    if (upTo === rects) return;
    const before = Bun.hash(fb);
    const next = fb.slice();
    for (; rects < upTo; rects++) drawRect(next, W, d.fbRects[rects]!);
    if (Bun.hash(next) === before) return;
    still(shown);
    fb.set(next);
    since = shown;
    pictures++;
  });
}
still(Number.POSITIVE_INFINITY);

const files = [...seen.values()];
const queue = [...files];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let f = queue.shift(); f; f = queue.shift()) {
    const p = Bun.spawn(['tesseract', join(out, f), '-', '--psm', '11'],
      { timeout: 60_000, stdout: 'pipe', stderr: 'ignore', env: { ...process.env, OMP_THREAD_LIMIT: '1' } });
    const text = await new Response(p.stdout).text();
    if (await p.exited !== 0) throw new Error('tesseract failed; it must read every picture');
    texts.set(`picture ${f}`, text);
  }
}));

const PATTERNS: [string, RegExp][] = [
  ['MAC address', /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi],
  ['IP address', /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g],
  ['e-mail address', /\b[\w.+-]+@[\w-]+\.[a-z]{2,}\b/gi],
  ['serial number', /\bS[MN][A-Z0-9]{8,}\b/g],
  ['identity setting', /\b(?:serial(?:number|no)?|snum|ssid|psk|passw(?:or)?d|token|account|(?:lan|access|reg|pin)code|bt_mac|wifi_mac)["']?(?:=["']?[^\s"',\]]+|\s*:\s*"[^"]+"|\s*:\s*(?=\S*\d)\S{4,})/gi],
];
const secret = values.private ? readFileSync(values.private, 'utf8').split('\n').filter((l) => l.length >= 4) : [];
const lost = Object.values(manifest.lost).reduce((a, b) => a + b, 0);
if (lost > 0) {
  findings++;
  console.log(`FOUND ${lost} lost ring records`);
}
for (const [name, text] of texts) {
  // Raw chunks hold pixels and counters: only exact values mean anything there.
  if (!name.startsWith('chunk')) {
    for (const [what, re] of PATTERNS) {
      for (const m of new Set(text.match(re) ?? [])) {
        if (NEUTRAL.some((n) => m.toLowerCase().includes(n.toLowerCase()))) continue;
        findings++;
        console.log(`FOUND ${what} in ${name}: ${m}`);
      }
    }
  }
  const low = text.toLowerCase();
  secret.forEach((v, i) => {
    if (!low.includes(v.toLowerCase())) return;
    findings++;
    console.log(`FOUND private value ${i + 1} in ${name}`);
  });
}
writeFileSync(join(out, 'console.txt'), texts.get('console') ?? '');
writeFileSync(join(out, 'pictures.txt'), files.map((f) => `== ${f}\n${texts.get(`picture ${f}`)!.replace(/\n+/g, '\n')}`).join('\n'));
const count = (n: string) => (texts.get(n) ?? '').length;
console.log(`${manifest.chunks.length} chunks, ${count('console')} console bytes, ${pictures} picture changes, ${files.length} distinct pictures read, ${secret.length} private values`);
console.log(`${shown.toFixed(1)} s, longest time between two states ${longestGap.toFixed(3)} s`);
console.log(findings === 0 ? 'No identity data and no gap found.' : `${findings} findings`);
process.exit(findings === 0 ? 0 : 1);
