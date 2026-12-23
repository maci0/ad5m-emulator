import { describe, expect, test } from 'bun:test';
import {
  buildKlipperFrame,
  crc16Ccitt,
  decodeVarint,
  KLIPPER_SYNC,
  KlipperStreamDecoder,
  STOCK_IDENTIFY_DICT,
} from './klipper-proto';

describe('KlipperStreamDecoder', () => {
  test('crc16Ccitt matches fixed reference vectors', () => {
    // Reference: Klipper klippy/msgproto.py crc16_ccitt
    expect(crc16Ccitt(new Uint8Array([0x06, 0x10, 0x05]))).toBe(0x2dd6);
    expect(crc16Ccitt(new Uint8Array([0x05, 0x10]))).toBe(0x9e81);
  });

  test('decodes framed get_clock and rejects corrupted frame', () => {
    const dec = new KlipperStreamDecoder();
    const good = buildKlipperFrame(3, new Uint8Array([5])); // get_clock
    let decoded = null;
    for (const b of good) decoded = dec.push(5, 0, b);
    expect(decoded).not.toBeNull();
    expect(decoded!.crcOk).toBe(true);
    expect(decoded!.seq).toBe(3);
    expect(decoded!.msgId).toBe(5);
    expect(decoded!.name).toBe('get_clock');

    const bad = good.slice();
    bad[2] = (bad[2] ?? 0) ^ 0xff;
    let decodedBad = null;
    for (const b of bad) decodedBad = dec.push(5, 0, b);
    expect(decodedBad).not.toBeNull();
    expect(decodedBad!.crcOk).toBe(false);
  });

  test('handles frame split across pushes and resyncs after noise', () => {
    const dec = new KlipperStreamDecoder();
    // Noise followed by sync, then a valid ack frame
    expect(dec.push(5, 0, 0xaa)).toBeNull();
    expect(dec.push(5, 0, 0xbb)).toBeNull();
    const noiseFrame = dec.push(5, 0, KLIPPER_SYNC);
    expect(noiseFrame!.crcOk).toBe(false);

    const ack = buildKlipperFrame(4, new Uint8Array([]));
    for (let i = 0; i < ack.length - 1; i++) {
      expect(dec.push(5, 1, ack[i]!)).toBeNull();
    }
    const okAck = dec.push(5, 1, ack[ack.length - 1]!);
    expect(okAck).not.toBeNull();
    expect(okAck!.crcOk).toBe(true);
    expect(okAck!.name).toBe('ack');
    expect(okAck!.seq).toBe(4);
  });

  test('keeps the two directions of a port apart', () => {
    const dec = new KlipperStreamDecoder();
    const sent = buildKlipperFrame(3, new Uint8Array([5]));
    const got = buildKlipperFrame(4, new Uint8Array([]));
    const out = [];
    for (let i = 0; i < Math.max(sent.length, got.length); i++) {
      if (i < sent.length) out.push(dec.push(1, 0, sent[i]!));
      if (i < got.length) out.push(dec.push(1, 1, got[i]!));
    }
    const frames = out.filter((f) => f !== null);
    expect(frames.map((f) => [f.dir, f.name, f.crcOk])).toEqual([[1, 'ack', true], [0, 'get_clock', true]]);
  });

  test('a sync byte inside a frame does not end it', () => {
    const dec = new KlipperStreamDecoder();
    const inside = buildKlipperFrame(1, new Uint8Array([14, 3, KLIPPER_SYNC])); // update_digital_out
    const frames = [];
    for (const b of [KLIPPER_SYNC, ...inside, ...inside]) {
      const f = dec.push(5, 0, b);
      if (f) frames.push([f.name, f.crcOk]);
    }
    expect(frames).toEqual([['update_digital_out', true], ['update_digital_out', true]]);
  });

  test('only signed types give negative numbers', () => {
    const dec = new KlipperStreamDecoder();
    const read = (payload: number[]) => {
      let f = null;
      for (const b of buildKlipperFrame(1, new Uint8Array(payload))) f = dec.push(1, 1, b);
      return f!.params;
    };
    expect(read([81, 0x7f])).toEqual({ clock: 0xffffffff });
    expect(read([85, 3, 0x7f])).toEqual({ oid: 3, pos: -1 });
  });

  test('reports unknown message IDs without guessing', () => {
    const dec = new KlipperStreamDecoder();
    const unknown = buildKlipperFrame(1, new Uint8Array([0x2d])); // id 45 not in subset
    let f = null;
    for (const b of unknown) f = dec.push(5, 0, b);
    expect(f!.crcOk).toBe(true);
    expect(f!.name).toBe('unknown_45');
  });

  test('round-trips full dictionary replacement', () => {
    const dec = new KlipperStreamDecoder();
    expect(dec.dictionarySource).toBe('stock-fallback');
    dec.loadDictionary(STOCK_IDENTIFY_DICT, 'stream');
    expect(dec.dictionarySource).toBe('stream');

    const clockResp = buildKlipperFrame(7, new Uint8Array([81 - 128 ? 0 : 0, 0])); // just verify id 22 queue_step
    void clockResp;
    const qs = buildKlipperFrame(7, new Uint8Array([22, 0, 10, 1, 0]));
    let f = null;
    for (const b of qs) f = dec.push(5, 0, b);
    expect(f!.crcOk).toBe(true);
    expect(f!.name).toBe('queue_step');
    expect(f!.params.oid).toBe(0);
  });

  test('decodes VLQ varint', () => {
    const [v1, o1] = decodeVarint(new Uint8Array([0x05]), 0);
    expect(v1).toBe(5);
    expect(o1).toBe(1);
    const [v2, o2] = decodeVarint(new Uint8Array([0x7f]), 0);
    expect(v2).toBe(-1);
    expect(o2).toBe(1);
  });
});

test('text of the boot loader before the first frame is a line, and the frame after it is read', () => {
  const dec = new KlipperStreamDecoder();
  const out = [...new TextEncoder().encode('Ready.\r\n'), ...buildKlipperFrame(4, new Uint8Array([5]))].map((b) => dec.push(1, 1, b)).filter((f) => f !== null);
  expect(out.map((f) => [f.text, f.name, f.crcOk])).toEqual([['Ready.', '', true], [undefined, 'get_clock', true]]);
});
