// fake-twin -> bridge -> recorder -> replay. The first and last state of the
// recording must equal the live states of the same virtual time, field by field.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Ad5mFault, Ad5mInput } from '../../web/src/twin/layout.gen.ts';
import { ReplayBackend } from '../../web/src/twin/replay.ts';
import { decodeTraceChunk } from '../../web/src/twin/replay-codec.ts';
import { indexTrace } from './index-trace.ts';
import { hasTwinHeader } from './machine.ts';
import { decodeFrame, FrameType } from './protocol.ts';
import { diff, fields, roundTrip, type RoundTrip, until } from './roundtrip.ts';
import { placeTwin } from './twin-place.ts';

const ROOT = resolve(import.meta.dir, '../..');
/** Virtual seconds; the waits below do not depend on the speed of the host. */
const RECORD_S = 2.6;
const AXIS_BLOCKED = Ad5mFault.AD5M_FAULT_AXIS_BLOCKED;

let dir = '';
let main: RoundTrip;
let blind: RoundTrip;

beforeAll(async () => {
  mkdirSync(join(ROOT, '.scratch'), { recursive: true });
  dir = mkdtempSync(join(ROOT, '.scratch/roundtrip-'));
  const fake = join(dir, 'fake-twin');
  const place = placeTwin(dir);
  const { twin } = place;
  const cc = Bun.spawnSync(['cc', '-Wall', '-Werror', '-O1', `-I${ROOT}/qemu/overlay/include/hw/ad5m`,
    '-o', fake, join(import.meta.dir, 'fake-twin.c'), '-lm'], { timeout: 60_000 });
  if (!cc.success) throw new Error(cc.stderr.toString());

  const writer = Bun.spawn([fake, '--twin', twin], { timeout: 90_000, stderr: 'inherit' });
  try {
    await until('the header of the twin file', () => hasTwinHeader(twin));
    main = await roundTrip({
      twin, trace: join(dir, 'trace'), recorderArgs: ['--chunk-s', '1', '--key-s', '100'],
      before: async (live) => {
        live.command(3, Ad5mInput.AD5M_IN_FILAMENT, 1);
        await until('filament input', () => ((live.latest?.inputs ?? 0) & Ad5mInput.AD5M_IN_FILAMENT) !== 0);
      },
      run: async (live) => {
        const from = live.latest!.vtimeNs;
        const reached = (s: number) => () => Number(live.latest!.vtimeNs - from) / 1e9 >= s;
        await until('half of the recording', reached(RECORD_S / 2));
        live.command(2, AXIS_BLOCKED, 1);
        await until('fault', () => (live.latest!.faults & AXIS_BLOCKED) !== 0);
        await until('end of the recording', reached(RECORD_S));
      },
    });
    blind = await roundTrip({
      twin, trace: join(dir, 'blind'), bridgeArgs: ['--read-only'], recorderArgs: ['--no-fb'],
      run: async (live) => {
        const refused = new Promise((done) => live.socket.addEventListener('message', (ev) => {
          if (decodeFrame(new Uint8Array(ev.data as ArrayBuffer))?.type === FrameType.ERROR) done(true);
        }));
        live.command(2, AXIS_BLOCKED, 0);
        await refused;
        const from = live.latest!.vtimeNs;
        await until('more states', () => live.latest!.vtimeNs > from + 300_000_000n);
      },
    });
  } finally {
    writer.kill();
    await writer.exited;
    place.remove();
  }
}, 90_000);

function chunks(name: string) {
  const { manifest } = name === 'trace' ? main : blind;
  return manifest.chunks.map((c) => decodeTraceChunk(new Uint8Array(gunzipSync(readFileSync(join(dir, name, c.file)))).buffer));
}

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('the manifest holds what is derived from the records', () => {
  expect(main.manifest).toMatchObject(indexTrace(join(dir, 'trace'), main.manifest.chunks));
  expect(main.manifest.deposition!.count).toBeGreaterThan(0);
  expect(main.manifest.chapters!.map((c) => c.id)).toContain('first-layer');
});

test('plastic after a seek equals the plastic after playing, forward and backward', async () => {
  const http = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => new Response(Bun.file(join(dir, 'trace', new URL(req.url).pathname))) });
  const replay = new ReplayBackend(`http://127.0.0.1:${http.port}`);
  const list: string[] = [];
  replay.onSeek = () => void (list.length = 0);
  replay.onDeposition((b) => {
    for (let i = 0; i < b.count; i++) list.push([...b.f32.slice(i * 6, i * 6 + 6), b.meta[i]].join());
  });
  try {
    await replay.start();
    /** The list after each state that playback stopped at. */
    const played = new Map<bigint, string[]>();
    for (let last = -1n; replay.status().phase === 'running'; await Bun.sleep(5)) {
      const ns = replay.snapshot()!.vtimeNs;
      if (ns !== last) played.set((last = ns), [...list]);
    }
    expect(list).toHaveLength(main.manifest.deposition!.count);
    const times = [...played.keys()];
    const some = times.filter((_, i) => i % 7 === 0 || i === times.length - 1);
    for (const ns of [...some, ...[...some].reverse()]) {
      await replay.seek(ns);
      expect(list).toEqual(played.get(ns)!);
    }
    expect(some.length).toBeGreaterThan(3);
  } finally {
    replay.dispose();
    await http.stop(true);
  }
}, 60_000);

test('the recording spans several chunks and most of the requested time', () => {
  expect(main.manifest.chunks.length).toBeGreaterThan(1);
  expect(Number(main.last.vtimeNs - main.first.vtimeNs) / 1e9).toBeGreaterThan(RECORD_S * 0.9);
});

test('first recorded state equals the live state', () => {
  expect(main.liveFirst).toBeDefined();
  expect(diff(main.first, main.liveFirst!)).toEqual([]);
});

test('last recorded state equals the live state', () => {
  expect(main.liveLast).toBeDefined();
  expect(diff(main.last, main.liveLast!)).toEqual([]);
});

test('states are thinned to the requested rate of virtual time', () => {
  const t = chunks('trace').flatMap((c) => c.snapshots.map((s) => s.vtimeNs));
  expect(main.manifest.snapshotHz).toBe(30);
  // One state per 1/30 s at most; the last one is always kept.
  const slots = t.slice(0, -1).map((ns) => ns / 33_333_333n);
  expect(new Set(slots).size).toBe(slots.length);
  expect(t.length).toBeLessThan(main.liveStates);
});

test('no deposition record is lost by thinning', () => {
  // The first state includes whatever was deposited before it.
  let filament = 0;
  chunks('trace').forEach((c, n) => {
    for (const b of c.depositions.slice(n === 0 ? c.marks[0]!.depositions : 0)) {
      for (let i = 0; i < b.count; i++) filament += Math.max(0, b.f32[i * 6 + 3]!);
    }
  });
  expect(main.manifest.lost.deposition).toBe(0);
  expect(filament).toBeCloseTo(main.last.filamentMm - main.first.filamentMm, 3);
});

test('every seek restores the screen of that time', () => {
  expect(main.manifest.framebuffer).toBe('recorded');
  // One keyframe, so later seeks draw on from an earlier chunk.
  expect(main.manifest.chunks.map((c) => c.keyframe)).toEqual(main.manifest.chunks.map((_, i) => i === 0));
  expect(main.seeks).toBeGreaterThan(10);
  expect(main.wrongScreens).toEqual([]);
});

test('--no-fb leaves the screen out and says so', () => {
  expect(blind.manifest.framebuffer).toBe('omitted');
  expect(blind.manifest.chunks.every((c) => c.keyframe)).toBe(true);
  expect(chunks('blind').flatMap((c) => c.fbRects)).toEqual([]);
  expect(blind.framebuffer).toBeNull();
});

test('a read-only bridge refuses commands', () => {
  expect(blind.first.faults & AXIS_BLOCKED).not.toBe(0);
  expect(blind.last.faults).toBe(blind.first.faults);
});

test('the recorder rejects unknown options', () => {
  const r = Bun.spawnSync(['bun', join(import.meta.dir, 'record.ts'), '--url', 'ws://127.0.0.1:9', '--out', dir, '--fb-every', '2'], { timeout: 60_000 });
  expect(r.exitCode).toBe(2);
});

test('the comparison covers every field with data that changes', () => {
  const { first, last } = main;
  const values = fields(last);
  expect(Object.entries(values).filter(([, v]) => !v).map(([k]) => k)).toEqual([]);
  const changed = diff(first, last).map((d) => d.split(':')[0]);
  for (const k of ['vtimeNs', 'pos.0', 'motorSteps.3', 'filamentMm', 'faults']) expect(changed).toContain(k);
  console.log(`compared ${Object.keys(values).length} fields; first ${first.vtimeNs} ns, last ${last.vtimeNs} ns`);
});

test('the comparison reports one altered field', () => {
  const { last } = main;
  expect(diff(last, { ...last, fan: { ...last.fan, pcb: 0.5 } })).toHaveLength(1);
});
