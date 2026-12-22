// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { ChapterFinder } from './chapters';
import { AD5M_DEP_RECORD_SIZE, AD5M_TWIN_STATE_SIZE, Ad5mDepRecordLayout as Dep, Ad5mTwinStateLayout } from './layout.gen';
import { decodeTraceChunk } from './replay-codec';
import { encodeRecord, encodeRect, parseManifest, TRACE_TAG } from './trace-records';

const at = (s: number, ...records: Uint8Array[]) => moment(s, 0, 0, ...records);
const moment = (s: number, stepHz: number, bedDuty: number, ...records: Uint8Array[]) => {
  const state = new Uint8Array(AD5M_TWIN_STATE_SIZE);
  const v = new DataView(state.buffer);
  v.setBigUint64(Ad5mTwinStateLayout.vtime_ns, BigInt(s) * 1_000_000_000n, true);
  v.setFloat32(Ad5mTwinStateLayout.motor_step_hz, stepHz, true);
  v.setFloat32(Ad5mTwinStateLayout.duty_bed, bedDuty, true);
  return [encodeRecord(TRACE_TAG.SNAPSHOT, state), ...records];
};
const text = (t: string) => encodeRecord(TRACE_TAG.CONSOLE, new TextEncoder().encode(t));
const fill = (x: number, y: number, w: number, h: number, colour: (i: number) => number[]) =>
  encodeRecord(TRACE_TAG.FB_RECT, encodeRect({ x, y, w, h, rgba: new Uint8Array(Array.from({ length: w * h }, (_, i) => [...colour(i), 255]).flat()) }));
const deposit = (e: number, flags: number, z = 0.2) => {
  const d = new Uint8Array(4 + AD5M_DEP_RECORD_SIZE);
  const v = new DataView(d.buffer);
  v.setUint32(0, 1, true);
  v.setFloat32(4 + Dep.z, z, true);
  v.setFloat32(4 + Dep.e_mm, e, true);
  v.setUint16(4 + Dep.flags, flags, true);
  return encodeRecord(TRACE_TAG.DEPOSITION, d);
};
const decode = (...moments: Uint8Array[][]) => decodeTraceChunk(new Uint8Array(Buffer.concat(moments.flat())).buffer);
const grey = () => [48, 48, 48];
const doneDialog = () => [fill(150, 70, 500, 310, () => [255, 255, 255]), fill(382, 102, 36, 36, () => [0, 210, 110])];

test('finds each chapter where the records show it, across chunks', () => {
  const finder = new ChapterFinder();
  finder.add(decode(
    at(0, fill(0, 0, 800, 480, () => [0, 0, 0]), text('[02.123]U-Boot 2018\r\n[    0.0')),
    moment(1, 500, 0.5, text('68909] cpu')),
    at(2, fill(0, 0, 800, 100, grey), deposit(0, 0)),
    at(3, fill(300, 100, 64, 64, (i) => [i % 7, 200, 9])),
    at(3, ...doneDialog()),
  ));
  finder.add(decode(
    at(4, fill(20, 72, 40, 40, () => [50, 141, 251])),
    at(5, fill(20, 324, 40, 40, () => [200, 200, 200])),
    moment(6, 0, 0.5, deposit(0, 1)),
    moment(7, -800, 0),
    moment(8, 0, 0.5),
    at(9, deposit(0.5, 1, 0.25)),
    at(10, deposit(0.5, 1, 0.2)),
    at(11, deposit(0.5, 1, 0.4)),
    at(12, deposit(0.5, 1, 0.6)),
    at(13, deposit(0.5, 1, 0.61), deposit(0, 0, 50), deposit(-1, 1, 50)),
    at(14, fill(150, 70, 500, 310, () => [255, 255, 255])),
    at(15, ...doneDialog()),
  ));
  expect(finder.chapters().map((c) => `${c.id} ${Number(c.ns) / 1e9}`)).toEqual([
    'power 0', 'kernel 1', 'home 5', 'homing 7', 'heating 8', 'first-layer 9', 'last-layer 12', 'done 15',
  ]);
});

test('the last line of U-Boot starts the kernel chapter', () => {
  const finder = new ChapterFinder();
  finder.add(decode(at(0, text('[04.600]Starting usb\r\n')), at(1, text('[04.674]Starting ker')), at(2, text('nel ...\r\n')), at(3, text('[    0.1'))));
  expect(finder.chapters().map((c) => `${c.id} ${Number(c.ns) / 1e9}`)).toEqual(['power 0', 'kernel 2']);
});

test('a recording without these events only has its start', () => {
  const finder = new ChapterFinder();
  finder.add(decode(at(0, fill(0, 0, 800, 480, grey), text('login: ')), at(1)));
  expect(finder.chapters()).toEqual([{ id: 'power', ns: '0' }]);
});

test('a manifest with a malformed chapter is refused', () => {
  const manifest = (chapters: unknown) => ({
    format: 'ad5m-trace', version: 1, durationNs: '9', framebuffer: 'omitted', mmioRegions: [], deposition: null, chapters,
    chunks: [{ file: 'c', startNs: '0', endNs: '9', byteLength: 0, keyframe: true, depositionsBefore: 0 }],
  });
  expect(parseManifest(manifest([{ id: 'home', ns: '5' }])).chapters).toHaveLength(1);
  for (const bad of [[{ id: 'other', ns: '5' }], [{ id: 'home', ns: 5 }], [{ id: 'home', ns: '10' }], [{ id: 'home', ns: '5' }, { id: 'done', ns: '4' }]]) {
    expect(() => parseManifest(manifest(bad))).toThrow('chapter');
  }
});
