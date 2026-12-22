import { describe, expect, test } from 'bun:test';
import { AD5M_DEP_RECORD_SIZE, AD5M_TWIN_STATE_SIZE, Ad5mTwinStateLayout } from './layout.gen';
import { ReplayBackend } from './replay';
import { decodeTraceChunk, gunzip } from './replay-codec';
import { encodeRect, DEPOSITION_FILE, TRACE_TAG, type TraceManifest } from './trace-records';
import { depositionRecords, encodeDepositions } from './deposition-file';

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

describe('ReplayBackend', () => {
  const record = (tag: number, payload: Uint8Array) => {
    const out = new Uint8Array(6 + payload.length);
    out[0] = tag;
    new DataView(out.buffer).setUint32(2, payload.length, true);
    out.set(payload, 6);
    return out;
  };
  /** A state at `ms`, one deposition record with x = ms, and a counter of ms reads. */
  const moment = (ms: number) => {
    const state = new Uint8Array(AD5M_TWIN_STATE_SIZE);
    new DataView(state.buffer).setBigUint64(Ad5mTwinStateLayout.vtime_ns, BigInt(ms) * 1_000_000n, true);
    const dep = new Uint8Array(4 + AD5M_DEP_RECORD_SIZE);
    new DataView(dep.buffer).setUint32(0, 1, true);
    // Every field differs from record to record.
    for (let o = 0; o < AD5M_DEP_RECORD_SIZE; o += 4) new DataView(dep.buffer).setFloat32(4 + o, ms * (1 + o) + o / 7, true);
    const counts = new Uint8Array(12);
    new DataView(counts.buffer).setUint32(0, 1, true);
    new DataView(counts.buffer).setUint32(4, ms, true);
    return [record(TRACE_TAG.SNAPSHOT, state), record(TRACE_TAG.DEPOSITION, dep), record(TRACE_TAG.MMIO_COUNTS, counts)];
  };

  async function withReplay(
    framebuffer: TraceManifest['framebuffer'],
    use: (r: ReplayBackend, seen: number[]) => Promise<void>,
    times: number[][] = [[0, 50, 100], [150, 200, 250]],
    damage = (planes: Uint8Array) => planes,
    pictures: number[] = [],
    refuseOnce: string[] = [],
  ) {
    const refused = new Set<string>();
    const pixel = (ms: number) => record(TRACE_TAG.FB_RECT, encodeRect({ x: 0, y: 0, w: 1, h: 1, rgba: new Uint8Array([ms, 0, 0, 255]) }));
    const chunk = (i: number) => Buffer.concat(times[i]!.flatMap((ms) => [...moment(ms), ...(pictures.includes(ms) ? [pixel(ms)] : [])]));
    const count = times.flat().length;
    const end = times.at(-1)!.at(-1)!;
    const manifest: TraceManifest = {
      format: 'ad5m-trace', version: 1, snapshotHz: 20, durationNs: `${end}000000`, framebuffer,
      lost: { deposition: 0, uart: 0, mmio: 0 }, fbWidth: 800, fbHeight: 480, mmioRegions: [],
      chunks: times.map((t, i) => ({ file: String(i), startNs: `${t[0]!}000000`, endNs: `${t.at(-1)!}000000`, byteLength: 0, keyframe: true, depositionsBefore: times.slice(0, i).flat().length })),
      deposition: { file: DEPOSITION_FILE, count, byteLength: 0 },
    };
    const http = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: async (req) => {
        const name = new URL(req.url).pathname.slice(1);
        if (refuseOnce.includes(name) && !refused.has(name)) {
          refused.add(name);
          return new Response('busy', { status: 503 });
        }
        if (name === 'manifest.json') return Response.json(manifest);
        if (name === DEPOSITION_FILE) return new Response(Bun.gzipSync(new Uint8Array(damage(encodeDepositions(depositionRecords(times.map((_, i) => chunk(i))))))));
        return new Response(Bun.gzipSync(chunk(Number(name))));
      },
    });
    const replay = new ReplayBackend(`http://127.0.0.1:${http.port}`);
    const seen: number[] = [];
    replay.onDeposition((b) => seen.push(b.f32[0]!));
    try {
      await replay.start();
      expect(replay.status().phase).toBe('running');
      await use(replay, seen);
    } finally {
      replay.dispose();
      await http.stop(true);
    }
  }

  test('releases each record with its state, once, across chunks', () => withReplay('omitted', async (r, seen) => {
    expect(seen).toEqual([0]);
    for (const end = Date.now() + 3000; r.status().phase === 'running' && Date.now() < end; await Bun.sleep(5)) {
      const ms = Number(r.snapshot()!.vtimeNs) / 1e6;
      expect(seen.at(-1)).toBe(ms);
      expect(r.mmioCounts()![0]).toBe(ms);
    }
    expect(r.status().phase).toBe('paused');
    expect(seen).toEqual([0, 50, 100, 150, 200, 250]);
  }));

  test('one server error per file stops neither playing nor a seek', () => withReplay('omitted', async (r, seen) => {
    for (const end = Date.now() + 5000; r.status().phase === 'running' && Date.now() < end;) await Bun.sleep(5);
    expect(r.status().phase).toBe('paused');
    expect(seen).toEqual([0, 50, 100, 150, 200, 250]);
    await r.seek(150_000_000n);
    expect(Number(r.snapshot()!.vtimeNs) / 1e6).toBe(150);
  }, undefined, undefined, undefined, ['manifest.json', '0', '1', DEPOSITION_FILE]));

  test('fbSeq changes with every picture, although the recorded one stands still', () => withReplay('recorded', async (r) => {
    r.pause();
    const seen = new Map<number, number>();
    for (const ms of [0, 50, 100, 150, 200, 250, 50]) {
      const before = r.snapshot()!.fbSeq;
      await r.seek(BigInt(ms) * 1_000_000n);
      expect(r.framebuffer()![0]).toBe(ms < 100 ? 1 : ms < 200 ? 100 : 200);
      if (ms === 100 || ms === 200) expect(r.snapshot()!.fbSeq).not.toBe(before);
      seen.set(r.snapshot()!.fbSeq, r.framebuffer()![0]!);
    }
    expect(new Set(seen.values()).size).toBe(3);
  }, [[1, 50, 100, 150], [200, 250]], undefined, [1, 100, 200]));

  test('plays at the speed of virtual time', () => withReplay('omitted', async (r) => {
    const from = performance.now();
    while (r.status().phase === 'running') await Bun.sleep(5);
    // Never early; the upper limit only catches a stuck or per-snapshot pace.
    expect(performance.now() - from).toBeGreaterThan(200);
    expect(performance.now() - from).toBeLessThan(2000);
  }));

  test('seeks to the first state at or after a time', () => withReplay('omitted', async (r) => {
    r.pause();
    for (const [to, at] of [[60, 100], [120, 150], [200, 200], [999, 250], [0, 0]] as const) {
      await r.seek(BigInt(to) * 1_000_000n);
      expect(Number(r.snapshot()!.vtimeNs) / 1e6).toBe(at);
    }
  }));

  const TIMES = [[0, 10], [20, 30, 40], [50], [60, 70, 80, 90]];
  /** All fields of all records since the last seek. */
  function plastic(r: ReplayBackend): () => string[] {
    let list: string[] = [];
    r.onSeek = () => (list = []);
    r.onDeposition((b) => {
      for (let i = 0; i < b.count; i++) list.push([...b.f32.slice(i * 6, i * 6 + 6), b.meta[i]].join());
    });
    return () => list;
  }

  test('a seek delivers the same records as playing to that time, forward and backward', () => withReplay('omitted', async (r) => {
    const list = plastic(r);
    r.pause();
    await r.seek(0n);
    const played = new Map([[0, [...list()]]]);
    r.resume();
    while (r.status().phase === 'running') {
      await Bun.sleep(1);
      played.set(Number(r.snapshot()!.vtimeNs) / 1e6, [...list()]);
    }
    expect(list()).toHaveLength(10);
    expect(played.size).toBeGreaterThan(2);
    const all = list();
    for (const to of [40, 60, 90, 50, 20, 80, 10, 0, 70, 30]) {
      await r.seek(BigInt(to) * 1_000_000n);
      expect(list()).toEqual(all.slice(0, to / 10 + 1));
      if (played.has(to)) expect(list()).toEqual(played.get(to)!);
    }
    // Playing on from a seek continues the same list.
    r.resume();
    while (r.status().phase === 'running') await Bun.sleep(1);
    expect(list()).toEqual(all);
  }, TIMES));

  test('a damaged deposition file fails the seek', () => withReplay('omitted', async (r) => {
    await expect(r.seek(60_000_000n)).rejects.toThrow('deposition file');
  }, TIMES, (planes) => planes.subarray(1)));

  test('offers a screen only if one was recorded', async () => {
    await withReplay('omitted', async (r) => expect(r.framebuffer()).toBeNull());
    await withReplay('recorded', async (r) => expect(r.framebuffer()).toHaveLength(800 * 480 * 4));
  });
});
