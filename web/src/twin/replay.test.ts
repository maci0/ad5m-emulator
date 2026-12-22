import { describe, expect, test } from 'bun:test';
import { AD5M_TWIN_STATE_SIZE, Ad5mTwinStateLayout } from './layout.gen';
import { decodeTraceChunk, gunzip, TRACE_TAG } from './replay-codec';

describe('replay chunk codec', () => {
  test('decodes snapshot, console and gzipped chunks', async () => {
    const snap = new Uint8Array(AD5M_TWIN_STATE_SIZE);
    const sv = new DataView(snap.buffer);
    sv.setUint32(Ad5mTwinStateLayout.boot_stage, 6, true);
    sv.setBigUint64(Ad5mTwinStateLayout.vtime_ns, 500_000_000n, true);
    sv.setFloat32(Ad5mTwinStateLayout.temp_hotend, 195.5, true);

    const consoleMsg = new TextEncoder().encode('OK\r\n');
    const chunk = new Uint8Array(6 + snap.length + 6 + consoleMsg.length);
    const cv = new DataView(chunk.buffer);
    cv.setUint8(0, TRACE_TAG.SNAPSHOT);
    cv.setUint32(2, snap.length, true);
    chunk.set(snap, 6);

    const off2 = 6 + snap.length;
    cv.setUint8(off2, TRACE_TAG.CONSOLE);
    cv.setUint32(off2 + 2, consoleMsg.length, true);
    chunk.set(consoleMsg, off2 + 6);

    // Compress with CompressionStream('gzip') and round-trip through gunzip
    const cs = new CompressionStream('gzip');
    const gz = await new Response(new Blob([chunk]).stream().pipeThrough(cs)).arrayBuffer();
    const raw = await gunzip(gz);
    const decoded = decodeTraceChunk(raw);

    expect(decoded.snapshots.length).toBe(1);
    expect(decoded.snapshots[0]!.bootStage).toBe(6);
    expect(decoded.snapshots[0]!.vtimeNs).toBe(500_000_000n);
    expect(decoded.snapshots[0]!.temp.hotend).toBeCloseTo(195.5, 2);
    expect(decoded.consoleBytes.length).toBe(1);
    expect(new TextDecoder().decode(decoded.consoleBytes[0]!)).toBe('OK\r\n');
  });
});
