// The engine as the page drives it: 60 pictures per second, each with what the
// machine did since the last.
// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, test } from 'bun:test';
import { Engine, type Frame, type Happening, PLACES, soft } from './engine';
import { Moves } from './moves';
import { FAN_NAMES, FANS, spin } from './voices';

const RATE = 48000;
const FPS = 60;
const OFF = FAN_NAMES.map(() => 0);
const only = (name: (typeof FAN_NAMES)[number], duty = 1) => FAN_NAMES.map((n) => (n === name ? duty : 0));

/** Speed of the head along x in mm/s at a machine time. */
type Course = (t: number) => number;

interface Play {
  course?: Course;
  /** The same along y. */
  across?: Course;
  seconds: number;
  /** Machine seconds per second, at a second of the sound. */
  rate?: (t: number) => number;
  /** Machine seconds that this picture is further than its clock says. */
  leap?: (picture: number) => number;
  frame?: (t: number, now: number) => Partial<Frame>;
  /** The page is busy: this picture is not drawn. */
  busy?: (picture: number) => boolean;
}

/** What is heard of a course, on the left. Machine time starts at 100 s. */
function play({ course = () => 0, across = () => 0, seconds, rate = () => 1, leap = () => 0, frame = () => ({}), busy = () => false }: Play): Float32Array {
  const engine = new Engine(RATE);
  const moves = new Moves();
  const out = new Float32Array(seconds * RATE);
  const right = new Float32Array(out.length);
  const pan = new Float32Array(PLACES.length * 2).fill(1);
  const per = RATE / FPS;
  let vt = 100;
  let recorded = 100;
  let x = 0;
  let y = 0;
  moves.add({ count: 1, f32: Float32Array.of(0, 0, 0, 0, 0.01, 0) }, vt);
  for (let at = 0; at < out.length; at += per) {
    const r = rate(at / RATE);
    vt += r / FPS + leap(at / per);
    if (busy(at / per)) {
      engine.render(out.subarray(at, at + per), right.subarray(at, at + per));
      continue;
    }
    // As the machine: a record is closed after 10 ms, and none is written at rest.
    const f32: number[] = [];
    while (recorded + 0.01 <= vt) {
      const v = course(recorded + 0.005 - 100);
      const w = across(recorded + 0.005 - 100);
      x += v * 0.01;
      y += w * 0.01;
      if (v !== 0 || w !== 0) f32.push(x, y, 0, 0, 0.01, 0);
      recorded += 0.01;
    }
    const pieces = moves.add({ count: f32.length / 6, f32: Float32Array.from(f32) }, vt);
    const now = vt - Math.max(0.004, (1.6 * r) / FPS);
    engine.tell({
      now, rate: r, until: moves.until, moves: pieces, happenings: [], running: true, present: true, jump: at === 0,
      amps: [0.9, 0.9, 0.6, 0.8], slip: [0, 0, 0, 0], duty: OFF, closed: 0, pan, ...frame(at / RATE, now),
    });
    engine.render(out.subarray(at, at + per), right.subarray(at, at + per));
  }
  return out;
}

const cut = (x: Float32Array, from: number, to: number) => x.subarray(Math.round(from * RATE), Math.round(to * RATE));
const rms = (x: Float32Array) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
/** Strength of one tone (Goertzel) under a Hann window. */
function tone(x: Float32Array, hz: number): number {
  const c = 2 * Math.cos((2 * Math.PI * hz) / RATE);
  let a = 0;
  let b = 0;
  for (let i = 0; i < x.length; i++) {
    const s = x[i]! * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / x.length)) + c * a - b;
    b = a;
    a = s;
  }
  return (4 * Math.sqrt(a * a + b * b - c * a * b)) / x.length;
}
/** The loudest tone between two pitches. */
function pitch(x: Float32Array, low: number, high: number, step = 5): number {
  let best = low;
  for (let hz = low; hz <= high; hz += step) if (tone(x, hz) > tone(x, best)) best = hz;
  return best;
}
/** Seconds in which the sound of the motors is there. */
const length = (x: Float32Array): number => {
  let n = 0;
  for (let i = 0; i + 240 <= x.length; i += 240) if (rms(x.subarray(i, i + 240)) > 0.02) n += 240;
  return n / RATE;
};
/** The steepest edge between two samples: a click is one. */
const edge = (x: Float32Array): number => {
  let top = 0;
  for (let i = 1; i < x.length; i++) top = Math.max(top, Math.abs(x[i]! - x[i - 1]!));
  return top;
};
/** 300 mm/s for `ms`, with the time to get there and back. */
const travel = (from: number, ms: number): Course => (t) => (t < from || t > from + ms / 1000 ? 0 : 300 * Math.min(1, (t - from) / 0.02, (from + ms / 1000 - t) / 0.02));

test('a move that begins and ends between two pictures is heard, at the pitch of its speed', () => {
  // 30 ms there within one picture of 1/30 s; the states on both sides say the motors stand.
  const x = play({ seconds: 1, course: (t) => (t >= 0.502 && t < 0.518 ? 300 : 0), rate: () => 1 });
  expect(rms(cut(x, 0.3, 0.45))).toBeLessThan(0.003);
  const loud = cut(x, 0.53, 0.58);
  expect(rms(loud)).toBeGreaterThan(0.01);
  expect(pitch(loud, 800, 1800, 10)).toBeGreaterThan(1200);
  expect(rms(cut(x, 0.8, 1))).toBeLessThan(0.003);
});

test('both belt motors at one rate neither cancel nor double, whatever came before', () => {
  // Along the diagonal only motor A turns, by an eighth of a full step more each time; then along x both do.
  const levels = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => {
    const v = 50 + n * 0.0625;
    const x = play({ seconds: 1.4, course: (t) => (t < 0.1 ? 0 : t < 0.3 ? v : 50), across: (t) => (t < 0.1 || t >= 0.3 ? 0 : v) });
    return 20 * Math.log10(tone(cut(x, 0.6, 1.3), 250));
  });
  expect(Math.max(...levels) - Math.min(...levels)).toBeLessThan(2);
});

test('pitch is that of the machine at any speed of its clock, length follows the clock', () => {
  const lengths = [0.3, 1, 2].map((r) => {
    const x = play({ seconds: 3, course: travel(0.2, 400), rate: () => r });
    const from = 0.2 / r + 0.15 / r + 0.05;
    // 300 mm/s along x are 1,500 full steps per second of both motors.
    expect(Math.abs(pitch(cut(x, from, from + 0.1 / r), 300, 3000, 10) - 1500)).toBeLessThanOrEqual(15);
    return length(x);
  });
  expect(lengths[1]!).toBeGreaterThan(0.36);
  expect(lengths[0]! / lengths[1]!).toBeCloseTo(1 / 0.3, 0);
  expect(lengths[2]! / lengths[1]!).toBeCloseTo(0.5, 1);
});

test('a clock that wanders between 0.3 and 1 makes no gaps and no wavering pitch', () => {
  const x = play({ seconds: 4, course: () => 300, rate: (t) => 0.65 + 0.35 * Math.sin(t * 9) });
  for (let t = 1; t < 3.9; t += 0.1) {
    const part = cut(x, t, t + 0.1);
    expect(Math.abs(pitch(part, 1300, 1700, 10) - 1500)).toBeLessThanOrEqual(10);
    expect(rms(part)).toBeGreaterThan(0.05);
  }
});

test('a busy page that draws every 0.05 to 0.3 s learns to stay behind, and the tone holds', () => {
  const waits = [3, 18, 6, 15, 2, 18, 9];
  const drawn = new Set<number>();
  for (let at = 0, i = 0; at < 600; at += waits[i++ % waits.length]!) drawn.add(at);
  const x = play({ seconds: 8, course: () => 300, busy: (n) => !drawn.has(n) });
  const whole = rms(cut(x, 4, 8));
  for (let t = 3; t < 7.95; t += 0.02) expect(rms(cut(x, t, t + 0.02))).toBeGreaterThan(whole / 3);
});

test('a pause, a jump and a look back at an earlier layer fade, without a click', () => {
  const steady = edge(cut(play({ seconds: 1, course: () => 300 }), 0.5, 1));
  const pause = play({ seconds: 2, course: () => 300, rate: (t) => (t > 1 && t < 1.5 ? 0 : 1) });
  expect(edge(cut(pause, 0.5, 2))).toBeLessThan(steady * 1.3);
  expect(rms(cut(pause, 1.2, 1.45))).toBeLessThan(rms(cut(pause, 0.5, 1)) / 50);
  expect(rms(cut(pause, 1.7, 2))).toBeGreaterThan(rms(cut(pause, 0.5, 1)) * 0.8);
  const back = play({ seconds: 2, course: () => 300, frame: (t) => ({ present: t < 1 || t > 1.5 }) });
  expect(edge(cut(back, 0.5, 2))).toBeLessThan(steady * 1.3);
  expect(rms(cut(back, 1.2, 1.45))).toBeLessThan(rms(cut(back, 0.5, 1)) / 50);
  // The picture is 3 s further at once.
  const jump = play({ seconds: 2, course: () => 300, leap: (n) => (n === 60 ? 3 : 0) });
  expect(edge(cut(jump, 0.5, 2))).toBeLessThan(steady * 1.3);
  expect(rms(cut(jump, 1.3, 2))).toBeGreaterThan(rms(cut(jump, 0.5, 1)) * 0.8);
});

test('an end stop knocks, a move that slows down does not', () => {
  const low = (x: Float32Array) => rms(cut(x, 0.47, 0.56));
  const stop = play({ seconds: 1, course: (t) => (t < 0.45 ? 50 : 0) });
  const slow = play({ seconds: 1, course: (t) => (t < 0.35 ? 50 : t < 0.45 ? 50 * (0.45 - t) * 10 : 0) });
  expect(low(stop)).toBeGreaterThan(low(slow) * 1.5);
});

test('a fan comes up to its pitch, and runs down', () => {
  const x = play({ seconds: 5, frame: (t) => ({ duty: only('part', t > 0.5 && t < 2.5 ? 1 : 0) }) });
  const blades = 16 * FANS.part.hz;
  expect(Math.abs(pitch(cut(x, 2.2, 2.5), blades - 200, blades + 200, 4) - blades)).toBeLessThan(25);
  // Measured on the real one: 94 % of the speed one second after the start.
  let v = 0;
  for (let t = 0; t < 1; t += 0.001) v = spin(v, 1, FANS.part, 0.001);
  expect(v).toBeCloseTo(0.94, 1);
  const early = cut(x, 0.75, 0.85);
  expect(pitch(early, 300, blades + 200, 20)).toBeLessThan(blades * 0.85);
  expect(rms(early)).toBeLessThan(rms(cut(x, 2.2, 2.5)) * 0.7);
  expect(rms(cut(x, 3, 3.1))).toBeLessThan(rms(cut(x, 2.2, 2.5)) / 2);
  expect(rms(cut(x, 4.8, 5))).toBeLessThan(rms(cut(x, 2.2, 2.5)) / 10);
});

test('of a slower fan the air falls more than the tone', () => {
  const [full, half] = [1, 0.5].map((d) => {
    const x = cut(play({ seconds: 3, frame: () => ({ duty: only('heatbreak', d) }) }), 2, 3);
    const hz = pitch(x, 7 * FANS.heatbreak.hz * d - 20, 7 * FANS.heatbreak.hz * d + 20, 1);
    return { tone: tone(x, hz), all: rms(x) };
  });
  expect(half!.all / full!.all).toBeLessThan(half!.tone / full!.tone);
});

test('door and lid dull what is inside', () => {
  const [open, closed] = [0, 1].map((c) => cut(play({ seconds: 2, frame: () => ({ duty: only('heatbreak'), closed: c }) }), 1, 2));
  const high = (x: Float32Array) => { let s = 0; for (let hz = 4000; hz < 6000; hz += 50) s += tone(x, hz); return s; };
  expect(high(closed!)).toBeLessThan(high(open!) * 0.5);
  expect(tone(closed!, 203)).toBeGreaterThan(tone(open!, 203) * 0.6);
});

test('the buzzer plays its note, and the plate answers the nozzle', () => {
  const once = (at: number, h: Happening) => (_t: number, now: number): Partial<Frame> => (now >= at && now < at + 0.9 / FPS ? { happenings: [h] } : {});
  const x = play({ seconds: 1, frame: once(100.4, { at: 100.42, kind: 'buzzer', hz: 3520 }) });
  expect(Math.abs(pitch(cut(x, 0.6, 0.9), 3000, 5000, 10) - 3520)).toBeLessThanOrEqual(10);
  const y = play({ seconds: 1, frame: once(100.4, { at: 100.42, kind: 'touch', grams: 100 }) });
  expect(rms(cut(y, 0.4, 0.5))).toBeGreaterThan(rms(cut(y, 0.2, 0.3)) * 2);
});

test('everything at once stays whole', () => {
  const x = play({ seconds: 2, course: (t) => 400 * Math.sign(Math.sin(t * 40)), frame: () => ({ duty: FAN_NAMES.map(() => 1), slip: [900, 900, 500, 900] }) });
  let top = 0;
  for (const v of x) top = Math.max(top, Math.abs(v));
  expect(top).toBeLessThan(1);
  expect(soft(0.5)).toBe(0.5);
  expect(soft(9)).toBeLessThanOrEqual(1);
});
