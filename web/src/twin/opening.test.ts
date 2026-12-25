// Each change of source and each control of the opening view, on a recording
// served over HTTP. The wall clock of the glide is the test's own.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, test } from 'bun:test';
import { Timeline } from '../scene/timeline';
import type { BackendStatus, DepositionBatch, TwinBackend, TwinSnapshot } from './backend';
import { AD5M_DEP_RECORD_SIZE, AD5M_TWIN_STATE_SIZE, Ad5mTwinStateLayout as St } from './layout.gen';
import { OpeningView } from './opening';
import { depositionRecords, encodeDepositions } from './deposition-file';
import { DEPOSITION_FILE, encodeRecord, encodeRect, TRACE_TAG } from './trace-records';

const MS = 1_000_000n;

/** The recorded nozzle: X in mm from the time in ms. */
const xAt = (ms: number) => 100 - ms * 0.1;

/** A state at `ms`, and one deposition record with x = ms. */
function moment(ms: number): Uint8Array[] {
  const state = new Uint8Array(AD5M_TWIN_STATE_SIZE);
  const v = new DataView(state.buffer);
  v.setBigUint64(St.vtime_ns, BigInt(ms) * MS, true);
  v.setFloat64(St.pos_x, xAt(ms), true);
  v.setFloat32(St.temp_hotend, 220, true);
  const dep = new Uint8Array(4 + AD5M_DEP_RECORD_SIZE);
  new DataView(dep.buffer).setUint32(0, 1, true);
  new DataView(dep.buffer).setFloat32(4, ms, true);
  return [encodeRecord(TRACE_TAG.SNAPSHOT, state), encodeRecord(TRACE_TAG.DEPOSITION, dep)];
}

const TIMES = [[0, 50, 100], [150, 200, 250]];
const manifest = {
  format: 'ad5m-trace', version: 1, snapshotHz: 20, durationNs: '250000000', framebuffer: 'recorded',
  lost: { deposition: 0, uart: 0, mmio: 0 }, fbWidth: 800, fbHeight: 480, mmioRegions: [],
  chunks: TIMES.map((t, i) => ({ file: `c${i}`, startNs: `${t[0]!}000000`, endNs: `${t[2]!}000000`, byteLength: 0, keyframe: true, depositionsBefore: i * 3 })),
  deposition: { file: DEPOSITION_FILE, count: 6, byteLength: 0 },
  chapters: [{ id: 'kernel', ns: '50000000' }, { id: 'home', ns: '200000000' }],
};
const chunk = (i: number) => {
  const [first, ...rest] = moment(TIMES[i]![0]!);
  const pixel = encodeRecord(TRACE_TAG.FB_RECT, encodeRect({ x: 0, y: 0, w: 1, h: 1, rgba: new Uint8Array([9, 9, 9, 255]) }));
  return new Response(Bun.gzipSync(Buffer.concat([first!, pixel, ...rest, ...TIMES[i]!.slice(1).flatMap(moment)])));
};

/** A machine that is where the test puts it. */
class Machine implements TwinBackend {
  readonly kind = 'native' as const;
  st: BackendStatus = { phase: 'idle' };
  state: TwinSnapshot | null = null;
  disposed = false;
  sent = 0;
  private statusFns = new Set<(s: BackendStatus) => void>();
  private depFns = new Set<(b: DepositionBatch) => void>();
  readonly fb = new Uint8ClampedArray(4);
  set(st: BackendStatus) {
    this.st = st;
    for (const fn of this.statusFns) fn(st);
  }
  put(ms: number, x: number, timeRatio = 0.2) {
    this.state = {
      bootStage: 0, vtimeNs: BigInt(Math.round(ms * 1e6)), timeRatio, motorSteps: [0, 0, 0, 0], motorStepHz: [0, 0, 0, 0],
      motorCurrentA: [0, 0, 0, 0], motorEnabled: 0, motorStalled: 0, pos: [x, 0, 0], filamentMm: 0,
      temp: { hotend: 20, bed: 20, chamber: 20, ambient: 20 }, duty: { hotend: 0, bed: 0 }, powerW: 0,
      fan: { part: 0, heatbreak: 0, chamber: 0, internal: 0, external: 0, pcb: 0 }, ledChamber: 0, lcdBacklight: 0, servoDeg: 0,
      weightG: 0, tvocPpm: 0, accelG: [0, 0, 0], buzzerHz: 0, inputs: 0, faults: 0, fbSeq: 0, depDropped: 0, hardware: null,
    };
  }
  deposit(x: number) {
    for (const fn of this.depFns) fn({ count: 1, f32: new Float32Array([x, 0, 0, 1, 0.01, 200]), meta: new Uint32Array([1]) });
  }
  status = () => this.st;
  onStatus = (fn: (s: BackendStatus) => void) => (this.statusFns.add(fn), () => void this.statusFns.delete(fn));
  onDeposition = (fn: (b: DepositionBatch) => void) => (this.depFns.add(fn), () => void this.depFns.delete(fn));
  start = async () => this.set({ phase: 'loading', label: 'boot', done: 0, total: 1 });
  pause = () => this.set({ phase: 'paused' });
  resume = () => this.set({ phase: 'running' });
  dispose = () => void (this.disposed = true);
  snapshot = () => this.state;
  framebuffer = () => this.fb;
  send = () => void this.sent++;
  onUart = () => () => {};
  onMmio = () => () => {};
  private readonly consoleFns = new Set<(b: Uint8Array) => void>();
  onConsole = (fn: (b: Uint8Array) => void) => (this.consoleFns.add(fn), () => void this.consoleFns.delete(fn));
  print(text: string) {
    for (const fn of this.consoleFns) fn(new TextEncoder().encode(text));
  }
  mmioRegions = () => [];
  mmioCounts = () => null;
  dramHeat = () => null;
  consoleInput = () => {};
}

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function open(files: (name: string) => Response | Promise<Response>) {
  const http = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => files(new URL(req.url).pathname.slice(1)) });
  const clock = { ms: 0 };
  const sim = new Machine();
  sim.put(9000, 0);
  sim.start = async () => sim.set({ phase: 'running' });
  const view = new OpeningView(`http://127.0.0.1:${http.port}/`, { fallback: () => sim, now: () => clock.ms });
  cleanup.push(() => http.stop(true), () => view.dispose());
  const log: (string | number)[] = [];
  view.onReset(() => log.push('reset'));
  view.onDeposition((b) => {
    for (let i = 0; i < b.count; i++) log.push(b.f32[i * 6]!);
  });
  return { view, clock, sim, log };
}
const good = (name: string) => {
  if (name === 'manifest.json') return Response.json(manifest);
  if (name !== DEPOSITION_FILE) return chunk(Number(name[1]));
  return new Response(Bun.gzipSync(new Uint8Array(encodeDepositions(depositionRecords(TIMES.map((t) => Buffer.concat(t.flatMap(moment))))))));
};

/** Bounded wait for the player's own timer or a request. */
async function until(what: string, ok: () => boolean): Promise<void> {
  for (const end = Date.now() + 20_000; !ok(); await Bun.sleep(5)) if (Date.now() > end) throw new Error(`Timed out: ${what}`);
}
const ms = (view: OpeningView) => Number(view.snapshot()!.vtimeNs) / 1e6;

describe('playing the recording', () => {
  test('starts by itself, with an honest label and the chapters of the manifest', async () => {
    const { view } = open(good);
    expect(view.status().phase).toBe('idle');
    const started = view.start();
    expect(view.state()).toMatchObject({ source: 'loading', label: 'Loading the recording', playing: false, recording: null });
    await started;
    const s = view.state();
    expect(s).toMatchObject({ source: 'recording', label: 'Recording', playing: true, interactive: false, problem: null });
    expect(s.recording!.chapters).toEqual([{ label: 'Boot', ns: 50n * MS }, { label: 'Menu', ns: 200n * MS }]);
    expect(s.recording!.endNs).toBe(250n * MS);
    expect(view.framebuffer()![0]).toBe(9);
  });

  test('pauses, also before it has loaded, and plays on', async () => {
    const { view } = open(good);
    const started = view.start();
    view.pause();
    await started;
    expect(view.state().playing).toBe(false);
    expect(ms(view)).toBe(0);
    await view.play();
    await until('the next state', () => ms(view) > 0);
    view.pause();
    expect(view.state().playing).toBe(false);
  });

  test('a seek resets the plastic before it delivers new records', async () => {
    const { view, log } = open(good);
    const started = view.start();
    view.pause();
    await started;
    log.length = 0;
    await view.seek(200n * MS);
    expect(ms(view)).toBe(200);
    expect(log).toEqual(['reset', 0, 50, 100, 150, 200]);
    await view.seek(50n * MS);
    expect(log.slice(6)).toEqual(['reset', 0, 50]);
    expect(view.state().playing).toBe(false);
  });

  test('ends paused, and play starts it over', async () => {
    const { view } = open(good);
    view.setSpeed(16);
    await view.start();
    await until('the end', () => !view.state().playing);
    expect(view.state()).toMatchObject({ speed: 16, recording: { ended: true } });
    view.setSpeed(0.1);
    await view.play();
    expect(view.state()).toMatchObject({ playing: true, recording: { ended: false } });
  });
});

describe('falling back to the simulated run', () => {
  const broken: [string, (name: string) => Response, RegExp][] = [
    ['missing', () => new Response(null, { status: 404 }), /404/],
    ['a web page', () => new Response('<!doctype html>'), /JSON/i],
    ['another format', () => Response.json({ format: 'other' }), /ad5m-trace/],
    ['a chunk that is no gzip', (n) => (n === 'manifest.json' ? good(n) : new Response('text')), /./],
    ['a damaged chunk', (n) => (n === 'manifest.json' ? good(n) : new Response(Bun.gzipSync(new Uint8Array([1, 0, 9, 0, 0, 0])))), /malformed/],
  ];
  for (const [name, files, why] of broken) {
    test(`recording is ${name}`, async () => {
      const { view } = open(files);
      await view.start();
      const s = view.state();
      expect(s).toMatchObject({ source: 'simulated', label: 'Simulated run, no firmware', playing: true, interactive: true, recording: null });
      expect(s.problem).toMatch(why);
      expect(view.status().phase).toBe('running');
      expect(ms(view)).toBe(9000);
    });
  }

  test('a console has the text up to the present place, whatever was skipped', async () => {
    const asked: string[] = [];
    const says = (i: number) => encodeRecord(TRACE_TAG.CONSOLE, new TextEncoder().encode(`${i}\n`));
    const four = [0, 1, 2, 3].map((i) => ({ ...manifest.chunks[0]!, file: `t${i}`, startNs: `${i * 100}000000`, endNs: `${i * 100 + 50}000000`, depositionsBefore: 0 }));
    const { view } = open((path) => {
      asked.push(path);
      const n = Number(/t(\d)$/.exec(path)?.[1] ?? -1);
      if (n < 0) return path.endsWith('manifest.json') ? Response.json({ ...manifest, chunks: four, deposition: null, chapters: [] }) : new Response('', { status: 404 });
      const [state] = moment(n * 100), [end] = moment(n * 100 + 50);
      return new Response(Bun.gzipSync(Buffer.concat([state!, ...(n === 1 ? [] : [says(n)]), end!])));
    });
    const started = view.start();
    view.pause();
    await started;
    const loads = (i: number) => asked.filter((p) => p.endsWith(`t${i}`)).length;
    await view.seek(350n * MS);
    // Nobody reads it, so nothing is loaded for it. The start had loaded 0 and 1.
    expect([loads(0), loads(1), loads(2), loads(3)]).toEqual([1, 1, 0, 1]);
    /** What a terminal shows: everything since it was last cleared. */
    const terminal = () => {
      let text = '';
      const off = view.onConsole((b) => (text += new TextDecoder().decode(b)));
      return { off, text: () => text.split('\x1bc').at(-1) };
    };
    const first = terminal();
    await until('the skipped text', () => first.text() === '0\n2\n3\n');
    await view.seek(0n);
    expect(first.text()).not.toContain('3');
    await view.seek(250n * MS);
    await until('the text up to there', () => first.text() === '0\n2\n');
    first.off();
    const second = terminal();
    expect(second.text()).toBe('0\n2\n');
    second.off();
    // Opened only after more chunks were played, it has each text once.
    await view.seek(200n * MS);
    await view.play();
    await until('the last chunk', () => ms(view) >= 300);
    const late = terminal();
    await until('the text of all', () => late.text() === '0\n2\n3\n');
  });

  test('a chunk that fails while playing or seeking', async () => {
    for (const how of ['play', 'seek']) {
      const { view, clock, log } = open((n) => (n === 'c1' ? new Response(null, { status: 404 }) : good(n)));
      await view.start();
      const x = view.snapshot()!.pos[0];
      expect(x).toBeGreaterThanOrEqual(90);
      if (how === 'seek') await view.seek(200n * MS);
      await until('the fallback', () => view.state().source === 'simulated');
      expect(view.state().problem).toContain('404');
      expect(log.at(-1)).toBe('reset');
      expect(view.snapshot()!.pos[0]).toBeGreaterThanOrEqual(90);
      clock.ms += 5000;
      expect(view.snapshot()!.pos[0]).toBe(0);
    }
  });

  test('stays paused if the visitor paused', async () => {
    const { view } = open(() => new Response(null, { status: 404 }));
    const started = view.start();
    view.pause();
    await started;
    expect(view.state()).toMatchObject({ source: 'simulated', playing: false });
    await view.play();
    expect(view.state().playing).toBe(true);
  });
});

describe('handing over to a machine', () => {
  async function playing() {
    const o = open(good);
    const started = o.view.start();
    o.view.pause();
    await started;
    await o.view.seek(100n * MS);
    o.log.length = 0;
    return { ...o, live: new Machine() };
  }

  test('a console opened late gets the text of its source, at most 1 MB', async () => {
    const { view, live } = await playing();
    const read = () => {
      let text = '';
      const off = view.onConsole((b) => (text += new TextDecoder().decode(b)));
      return { text: () => text, off };
    };
    view.attachLive(live);
    live.put(5, 1);
    live.set({ phase: 'running' });
    view.snapshot();
    expect(view.state().source).toBe('live');
    live.print('boot0\n');
    live.print('login: ');
    const early = read();
    expect(early.text()).toBe('boot0\nlogin: ');
    live.print('root');
    expect(early.text()).toBe('boot0\nlogin: root');
    early.off();
    for (let i = 0; i < 40; i++) live.print(String(i % 10).repeat(32768));
    const late = read();
    expect(late.text().length).toBe(1 << 20);
    expect(late.text()).toEndWith('9');

    const next = new Machine();
    view.attachLive(next);
    next.put(5, 1);
    next.set({ phase: 'running' });
    view.snapshot();
    next.print('new');
    // Open ones are cleared, and the old text is gone for new ones.
    expect(late.text()).toEndWith('\x1bcnew');
    expect(read().text()).toBe('new');
  });

  test('the recording stays until the machine runs and has a state', async () => {
    const { view, live } = await playing();
    view.attachLive(live);
    expect(live.st.phase).toBe('loading');
    expect(ms(view)).toBe(100);
    live.set({ phase: 'running' });
    expect(ms(view)).toBe(100);
    expect(view.state().source).toBe('recording');
    live.put(5, -100);
    view.snapshot();
    expect(view.state()).toMatchObject({ source: 'live', label: 'Real firmware, native', switching: true, interactive: true, playing: true, recording: null });
    expect(view.kind).toBe('native');
    view.send({ op: 'touch', x: 1, y: 1, down: true });
    expect(live.sent).toBe(1);
  });

  test('the state glides, time runs forward, then the machine is shown as it is', async () => {
    const { view, live, clock, log } = await playing();
    const before = view.snapshot()!;
    live.st = { phase: 'running' };
    live.put(5, -100);
    view.attachLive(live);
    const first = view.snapshot()!;
    expect(first.pos).toEqual(before.pos);
    expect(first.temp).toEqual(before.temp);
    expect(first.vtimeNs).toBe(before.vtimeNs);
    expect(first.fbSeq).not.toBe(before.fbSeq);
    expect(log).toEqual(['reset']);
    live.deposit(7);
    expect(log).toEqual(['reset', 7]);
    clock.ms += 600;
    expect(view.snapshot()!.pos[0]).toBeCloseTo((before.pos[0] - 100) / 2, 6);
    clock.ms += 700;
    live.put(100, -100);
    const after = view.snapshot()!;
    expect(after).toMatchObject({ pos: [-100, 0, 0], temp: live.state!.temp, timeRatio: 0.2 });
    expect(after.vtimeNs).toBe(before.vtimeNs + 1300n * MS);
    expect(view.state().switching).toBe(false);
    live.put(110, -100);
    expect(view.snapshot()!.vtimeNs).toBe(after.vtimeNs + 10n * MS);
    expect(view.machineTimeNs()).toBe(110n * MS);
  });

  test('the speed of the machine is measured over two seconds, for every place that shows it', async () => {
    const { view, live, clock } = await playing();
    expect(view.liveRate()).toBeNull();
    live.st = { phase: 'running' };
    live.put(1000, 0);
    view.attachLive(live);
    view.snapshot();
    expect(view.liveRate()).toBeNull();
    clock.ms += 1999;
    live.put(1900, 0);
    expect(view.liveRate()).toBeNull();
    clock.ms += 1;
    live.put(2000, 0);
    expect(view.liveRate()).toEqual({ x: 0.5, atNs: 2000n * MS });
    clock.ms += 500;
    live.put(2001, 0);
    expect(view.liveRate()).toEqual({ x: 0.5, atNs: 2000n * MS });
    clock.ms += 1500;
    live.put(5000, 0);
    expect(view.liveRate()).toEqual({ x: 1.5, atNs: 5000n * MS });
    live.set({ phase: 'error', message: 'no memory' });
    expect(view.liveRate()).toBeNull();
  });

  test('a machine that fails first leaves the recording playing', async () => {
    const { view, live } = await playing();
    view.attachLive(live);
    live.set({ phase: 'error', message: 'no memory' });
    expect(ms(view)).toBe(100);
    expect(view.state()).toMatchObject({ source: 'recording', problem: 'Real firmware: no memory' });
    expect(live.disposed).toBe(true);
    const next = new Machine();
    next.start = () => Promise.reject(new Error('refused'));
    view.attachLive(next);
    await until('the refusal', () => view.state().problem !== null);
    expect(view.state()).toMatchObject({ source: 'recording', problem: 'Real firmware: refused' });
  });

  test('a machine that fails later is reported and stays the source', async () => {
    const { view, live } = await playing();
    live.st = { phase: 'running' };
    live.put(5, 0);
    view.attachLive(live);
    view.snapshot();
    live.set({ phase: 'error', message: 'stopped' });
    expect(view.status()).toEqual({ phase: 'error', message: 'stopped' });
    expect(view.state()).toMatchObject({ source: 'live', label: 'Printer stopped', playing: false, interactive: false, ended: true, problem: 'Real firmware: stopped' });
  });

  test('a machine that is ready before the recording has loaded wins', async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { view } = open(async (n) => (await gate, good(n)));
    const started = view.start();
    const live = new Machine();
    live.st = { phase: 'running' };
    live.put(5, -100);
    view.attachLive(live);
    expect(view.snapshot()!.pos[0]).toBe(-100);
    release();
    await started;
    expect(view.state().source).toBe('live');
    expect(view.snapshot()!.pos[0]).toBe(-100);
  });

  test('the simulated run hands over in the same way', async () => {
    const { view, sim } = open(() => new Response(null, { status: 404 }));
    await view.start();
    view.snapshot();
    const live = new Machine();
    live.st = { phase: 'running' };
    live.put(5, -100);
    view.attachLive(live);
    expect(view.snapshot()!.pos[0]).toBe(0);
    expect(view.state().source).toBe('live');
    expect(sim.disposed).toBe(true);
  });

  test('dispose closes the machine that is waiting as well', async () => {
    const { view, live } = await playing();
    view.attachLive(live);
    view.dispose();
    expect(live.disposed).toBe(true);
    expect(view.status().phase).toBe('idle');
  });

  // The 3D view reads the pose from scene/timeline.ts, which trails the state.
  for (const machine of ['fresh', 'ahead', 'slow']) {
    test(`the drawn nozzle does not jump (${machine} machine)`, async () => {
      const { view, live, clock } = await playing();
      const line = new Timeline(view);
      let resets = 0;
      line.onReset = () => resets++;
      const xs: number[] = [];
      const frames = (n: number, each: (i: number) => void) => {
        for (let i = 0; i < n; i++) {
          clock.ms += 1000 / 60;
          each(i);
          line.tick(1 / 60);
          xs.push(line.pose[0]!);
        }
      };
      frames(10, () => {});
      expect(xs.at(-1)).toBeCloseTo(90, 6);
      live.st = { phase: 'running' };
      const base = machine === 'ahead' ? 900_000 : 0;
      const pace = machine === 'slow' ? 2 : 1000 / 60;
      // A machine that moves while it takes over.
      view.attachLive(live);
      frames(180, (i) => live.put(base + i * pace, -100 + Math.sin(i / 20) * 5, pace / (1000 / 60)));
      const steps = xs.slice(1).map((x, i) => Math.abs(x - xs[i]!));
      // 190 mm in 1.2 s, eased, is 4 mm in the fastest frame.
      expect(Math.max(...steps)).toBeLessThan(8);
      expect(resets).toBe(0);
      expect(Math.abs(xs.at(-1)! - live.state!.pos[0])).toBeLessThan(1.5);
    });
  }
});
