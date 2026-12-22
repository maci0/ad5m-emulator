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
