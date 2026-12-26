// The sound of the printer, sample by sample. It runs in an AudioWorklet, and
// in Bun for tests and for files to listen to (tools/sound/render.ts).
//
// Pitch and length are two things here. Every tone has the pitch of the real
// machine at that moment, however fast the machine's clock runs in this
// browser; how long it lasts follows that clock, like the picture. A clock of
// 0.3 to 1 that wanders with the load would otherwise be heard as a false and
// wavering pitch. What rings (frame, plate, room) rings in real time.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AXES, PIECE, speedIn } from './moves';
import { BARE, blow, BODY, BUZZER, COIL, FAN_NAMES, FANS, hum, loud, PIEZO, PLATE, spin, STALL, wave } from './voices';

/** Places in the order of `Frame.pan`: the motors, the fans, then these. */
export const PLACES = [
  'pulley_a', 'pulley_b', 'zmotor_pulley', 'e_shaft',
  ...FAN_NAMES.map((n) => FANS[n].part),
  'toolhead', 'bed', 'servo_horn', 'mainboard', 'frame',
] as const;
const FAN = AXES;
const HEAD = FAN + FAN_NAMES.length;
const BED = HEAD + 1;
const SERVO = HEAD + 2;
const BUZZ = HEAD + 3;
const WHOLE = HEAD + 4;
/** Places inside the chamber. The motors of the belts, Z and the electronics are not. */
const INSIDE = PLACES.map((_, i) => i === 3 || i === HEAD || i === BED || i === SERVO || (i >= FAN && i < HEAD && FANS[FAN_NAMES[i - FAN]!].inside));

/** One thing that happens at a machine time. */
export type Happening =
  | { at: number; kind: 'buzzer'; hz: number }
  /** The nozzle meets the plate with this many grams. */
  | { at: number; kind: 'touch'; grams: number }
  /** The servo turns by this many degrees. */
  | { at: number; kind: 'servo'; degrees: number };

/** What the page tells once per picture. */
export interface Frame {
  /** Machine time of the picture, s. */
  now: number;
  /** Machine seconds per second. */
  rate: number;
  /** The motion is known up to here. */
  until: number;
  /** Pieces of motion since the last frame, `PIECE` numbers each. */
  moves: Float64Array;
  happenings: readonly Happening[];
  /** The clock runs, so there is something to hear. */
  running: boolean;
  /** The picture shows the machine of now, not an earlier layer. */
  present: boolean;
  /** What went before is of another time: forget it. */
  jump: boolean;
  /** Motor current in A, 0 without current. */
  amps: readonly number[];
  /** Full steps/s of a motor that slips, else 0. */
  slip: readonly number[];
  /** Duty of each fan in the order of FAN_NAMES. */
  duty: readonly number[];
  /** 0 with door and lid open, 1 with both closed. */
  closed: number;
  /** Left and right level of each place. */
  pan: Float32Array;
}

/** Samples between two looks at the motion: 0.7 ms at 48 kHz. */
const STEP = 32;
const MAX_FANS = FAN_NAMES.length;
/** Seconds the sound is behind the picture. */
const LAG = 0.025;
/** And at most, more than that, on a page that draws seldom: the time between two of its pictures. */
const MOST_LAG = 0.35;
/** Shapes that no parameter changes, shared by all engines. */
// Motor B a quarter of a period ahead, see `together`.
const COILS = COIL.map((p, k) => wave(p, 2048, k === 1 ? 0.25 : 0));
const SLIP = wave(STALL);
const TURNS = FAN_NAMES.map((n) => wave(FANS[n].tone, 4096));
const PULSE = wave(BUZZER);
/** Effective value of each wave, so that the levels in voices.ts mean what they say. */
const power = (t: Float32Array): number => Math.sqrt(t.reduce((a, x) => a + x * x, 0) / t.length);
const TURN_POWER = TURNS.map(power);
const COIL_POWER = COILS.map(power);

/** Resonances side by side, on one signal. */
class Bank {
  private readonly c: Float64Array;
  private readonly s: Float64Array;
  constructor(list: readonly (readonly [hz: number, q: number, level: number])[], rate: number) {
    this.c = new Float64Array(list.length * 4);
    this.s = new Float64Array(list.length * 2);
    list.forEach(([hz, q, level], i) => {
      const w = (2 * Math.PI * hz) / rate;
      const alpha = Math.sin(w) / (2 * q);
      this.c.set([(alpha / (1 + alpha)) * level, (-2 * Math.cos(w)) / (1 + alpha), (1 - alpha) / (1 + alpha), 0], i * 4);
    });
  }
  /** Adds what rings to `out`. */
  run(x: Float32Array, out: Float32Array, n: number): void {
    const { c, s } = this;
    for (let k = 0; k < s.length / 2; k++) {
      const g = c[k * 4]!;
      const a1 = c[k * 4 + 1]!;
      const a2 = c[k * 4 + 2]!;
      let p = s[k * 2]!;
      let q = s[k * 2 + 1]!;
      for (let i = 0; i < n; i++) {
        // Band pass, transposed direct form II; the tiny number keeps the CPU off denormals.
        const u = x[i]! * g;
        const y = u + p;
        p = q - a1 * y + 1e-20;
        q = -u - a2 * y;
        out[i]! += y;
      }
      s[k * 2] = p;
      s[k * 2 + 1] = q;
    }
  }
}

/** A small room: four delays that feed each other, dull at the top. */
class Room {
  private readonly lines: Float32Array[];
  private readonly at = [0, 0, 0, 0];
  private readonly low = [0, 0, 0, 0];
  private readonly back: number[];
  constructor(rate: number) {
    const len = [0.0113, 0.0171, 0.0233, 0.0297].map((s) => Math.round(s * rate));
    this.lines = len.map((n) => new Float32Array(n));
    // 60 dB in 0.35 s, a furnished room.
    this.back = len.map((n) => 10 ** ((-3 * n) / rate / 0.35));
  }
  run(x: Float32Array, l: Float32Array, r: Float32Array, n: number, wet: number): void {
    const { lines, at, low, back } = this;
    for (let i = 0; i < n; i++) {
      const o = [0, 0, 0, 0];
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        const v = lines[k]![at[k]!]!;
        low[k] = low[k]! + 0.45 * (v - low[k]!);
        o[k] = low[k]! * back[k]!;
        sum += o[k]!;
      }
      for (let k = 0; k < 4; k++) {
        const line = lines[k]!;
        line[at[k]!] = x[i]! + o[k]! - sum / 2 + 1e-20;
        at[k] = at[k]! + 1 === line.length ? 0 : at[k]! + 1;
      }
      l[i]! += wet * (o[0]! + o[2]!);
      r[i]! += wet * (o[1]! + o[3]!);
    }
  }
}

export class Engine {
  /** Machine time that is heard now, s. */
  head = NaN;
  private frame: Frame | null = null;
  private since = 0;
  /** Pieces that are still to be heard. */
  private queue: Float64Array[] = [];
  private happenings: Happening[] = [];
  private lag = 0;
  private starved = 0;
  private readonly speed = new Float64Array(AXES);
  private readonly edge = new Float64Array(AXES);
  private readonly pull = new Float64Array(AXES);
  private readonly phase = new Float64Array(AXES);
  private readonly level = new Float64Array(AXES);
  private belt = 0;
  private motion = 0;
  private master = 0;
  private closed = 1;
  private readonly fans = FAN_NAMES.map((_, i) => ({ speed: 0, phase: 0, tone: 0, air: 0, low: 0, high: 0, drift: 0, gust: 0, from: (i * 40503) & 0x1ffff }));
  private readonly pan = new Float32Array(PLACES.length * 2);
  private fresh = true;
  private buzz = { hz: 0, phase: 0, level: 0 };
  private servo = { left: 0, phase: 0, level: 0 };
  private hiss = 0;
  private hissLow = 0;
  private beltLow = 0;
  private beltHigh = 0;
  private hum = 0;
  private bump = 0;
  private slap = 0;
  private burst = 0;
  private readonly dull = new Float64Array(2);
  private readonly noise: Float32Array;
  private readonly pink: Float32Array;
  private from = 0;
  private seed: number;
  private readonly way = [0, 0];
  private readonly body: Bank;
  private readonly plate: Bank;
  private readonly piezo: Bank;
  private readonly room: Room;
  private readonly one = new Float32Array(STEP);
  private readonly bodyIn = new Float32Array(STEP);
  private readonly plateIn = new Float32Array(STEP);
  private readonly rung = new Float32Array(STEP);
  private readonly struck = new Float32Array(STEP);
  private readonly inL = new Float32Array(STEP);
  private readonly inR = new Float32Array(STEP);
  private readonly outL = new Float32Array(STEP);
  private readonly outR = new Float32Array(STEP);
  private readonly wet = new Float32Array(STEP);
  private ready = STEP;

  constructor(private readonly rate: number, seed = 1) {
    this.seed = seed;
    const n = 1 << 17;
    this.noise = new Float32Array(n);
    this.pink = new Float32Array(n);
    // Equal power per octave: the air of the fans, up to a few kHz.
    const b = [0, 0, 0];
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < n; i++) {
        const w = pass ? this.noise[i]! : (this.noise[i] = this.random() * 2 - 1);
        b[0] = 0.99765 * b[0]! + w * 0.099046;
        b[1] = 0.963 * b[1]! + w * 0.2965164;
        b[2] = 0.57 * b[2]! + w * 1.0526913;
        this.pink[i] = (b[0] + b[1] + b[2] + w * 0.1848) * 0.35;
      }
    }
    this.body = new Bank(BODY, rate);
    this.plate = new Bank(PLATE, rate);
    this.piezo = new Bank(PIEZO, rate);
    this.room = new Room(rate);
  }

  private random(): number {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) | 0;
    return (this.seed >>> 0) / 4294967296;
  }

  /** News from the page. */
  tell(f: Frame): void {
    if (f.jump) {
      this.queue = [];
      this.happenings = [];
      this.head = NaN;
    }
    for (let i = 0; i < f.moves.length; i += PIECE) this.queue.push(f.moves.subarray(i, i + PIECE));
    this.happenings.push(...f.happenings);
    // A page that hears nothing for long must not fill the memory.
    if (this.queue.length > 4000) this.queue.splice(0, this.queue.length - 2000);
    this.frame = f;
    this.since = 0;
    if (this.fresh) {
      this.fresh = false;
      this.pan.set(f.pan);
      this.closed = f.closed;
      // What already runs is not heard starting.
      this.fans.forEach((a, k) => { a.speed = f.duty[k]!; });
    }
  }

  /** Fill both channels. */
  render(left: Float32Array, right: Float32Array): void {
    for (let i = 0; i < left.length; i++) {
      if (this.ready === STEP) {
        this.step();
        this.ready = 0;
      }
      left[i] = this.outL[this.ready]!;
      right[i] = this.outR[this.ready]!;
      this.ready++;
    }
  }

  /** Move the machine time on by one step and set the speeds there; false when the motion is not to be heard. */
  private follow(f: Frame, dt: number): boolean {
    this.since += dt;
    const want = f.now - LAG * f.rate - this.lag + Math.min(0.25, this.since) * f.rate;
    if (Number.isNaN(this.head) || Math.abs(want - this.head) > 0.4 * Math.max(1, f.rate)) {
      // A jump: silence first, then on from the new place.
      if (this.motion > 0.001 && !Number.isNaN(this.head)) return false;
      this.head = Math.min(want, f.until);
      this.edge.fill(0);
      while (this.queue.length > 0 && this.queue[0]![1]! <= this.head) this.queue.shift();
      this.happenings = this.happenings.filter((h) => h.at > this.head - 0.05);
    }
    // The pace is corrected by a quarter at most, which changes lengths, never the pitch.
    const pace = Math.max(-0.25, Math.min(0.25, (want - this.head) / Math.max(0.02, 0.2 * f.rate)));
    let next = this.head + dt * f.rate * (1 + pace);
    if (next > f.until) {
      next = Math.max(this.head, f.until);
      // The page is late: hold the tone for a moment, then fall silent and stay further behind.
      this.starved += dt;
      this.lag = Math.min(MOST_LAG * f.rate, this.lag + dt * f.rate);
    } else {
      this.starved = 0;
      this.lag *= 1 - dt / 20;
    }
    this.head = next;
    // Where the known motion ends nobody knows whether the motors stop: they go on until the page tells.
    if (this.starved === 0) this.hear(f);
    // A clock that stands would hold the last tone for ever.
    return this.starved < 0.02 && f.rate > 0.01;
  }

  /**
   * Along x or y both belt motors run at the same rate, and one frame takes
   * both. Their waves would cancel or double by the chance of their phases. A
   * motor that starts or turns round takes the phase of the other; after that B
   * follows A by up to 0.5 % of its rate, which no ear tells from none. The
   * partials of B are a quarter of a period ahead, so the powers add.
   */
  private together(dt: number): void {
    const [a, b] = [this.speed[0]!, this.speed[1]!];
    for (let k = 0; k < 2; k++) {
      const v = this.speed[k]!;
      const way = Math.abs(v) < 4 ? 0 : Math.sign(v);
      if (way === 0 || way !== this.way[k]) this.phase[k] = this.phase[1 - k]!;
      this.way[k] = way;
    }
    if (Math.abs(Math.abs(a) - Math.abs(b)) > 0.02 * Math.abs(a)) return;
    let off = this.phase[0]! - this.phase[1]!;
    off -= Math.round(off);
    const most = 0.005 * (Math.abs(b) / 4) * dt;
    this.phase[1]! += Math.max(-most, Math.min(most, off));
  }

  /** The speeds at `head`, and the jolts since the last step. */
  private hear(f: Frame): void {
    while (this.queue.length > 0 && this.queue[0]![1]! <= this.head) {
      const p = this.queue.shift()!;
      for (let k = 0; k < AXES; k++) {
        this.jolt(k, p[2 + k * 3]! - this.edge[k]!);
        this.edge[k] = p[4 + k * 3]!;
      }
    }
    const p = this.queue[0];
    if (p && p[0]! <= this.head) {
      const len = p[1]! - p[0]!;
      const u = (this.head - p[0]!) / len;
      for (let k = 0; k < AXES; k++) {
        const [a, m, b] = [p[2 + k * 3]!, p[3 + k * 3]!, p[4 + k * 3]!];
        this.jolt(k, a - this.edge[k]!);
        this.edge[k] = a;
        const v = speedIn(a, m, b, u);
        this.pull[k] = (b - a) / len;
        this.speed[k] = v;
      }
    } else {
      for (let k = 0; k < AXES; k++) {
        this.jolt(k, -this.edge[k]!);
        this.edge[k] = 0;
        this.speed[k] = 0;
        this.pull[k] = 0;
      }
    }
    for (let k = 0; k < AXES; k++) if (f.slip[k]) this.speed[k] = f.slip[k]!;
    while (this.happenings.length > 0 && this.happenings[0]!.at <= this.head) {
      const h = this.happenings.shift()!;
      if (!f.present) continue;
      if (h.kind === 'buzzer') this.buzz.hz = h.hz;
      else if (h.kind === 'servo') this.servo.left = Math.min(0.5, (Math.abs(h.degrees) / 60) * 0.12);
      else this.tap(Math.min(1, h.grams / 400));
    }
  }

  /** A sudden change of speed, in full steps/s: the frame or the bed takes the blow. */
  private jolt(k: number, by: number): void {
    const v = Math.abs(by);
    if (v < 20 || this.motion < 0.5) return;
    // Z carries the bed, a light touch of 5 mm/s is felt in it.
    if (k === 2) this.slap += Math.min(1, Math.sqrt(v / 500));
    else if (k < 2) this.bump += Math.sign(by) * Math.min(1, v / 500);
    if (k < 3) this.burst = Math.max(this.burst, Math.min(1, v / 400) * 0.5);
  }

  private tap(size: number): void {
    this.slap += 0.5 * size;
    this.burst = Math.max(this.burst, 0.25 * size);
  }

  private step(): void {
    const { rate, one, bodyIn, plateIn, inL, inR, outL, outR, rung, struck, wet, noise, pink } = this;
    outL.fill(0);
    outR.fill(0);
    const f = this.frame;
    if (!f) return;
    const dt = STEP / rate;
    const mask = noise.length - 1;
    inL.fill(0);
    inR.fill(0);
    bodyIn.fill(0);
    plateIn.fill(0);
    rung.fill(0);
    struck.fill(0);
    this.from = (this.from + STEP) & mask;
    const near = 1 - Math.exp(-dt / 0.03);
    for (let i = 0; i < this.pan.length; i++) this.pan[i]! += (f.pan[i]! - this.pan[i]!) * near;
    this.closed += (f.closed - this.closed) * (1 - Math.exp(-dt / 0.12));
    const heard = this.follow(f, dt) && f.present && f.running;
    const motionTo = heard ? 1 : 0;
    this.motion += Math.max(-dt / 0.012, Math.min(dt / 0.012, motionTo - this.motion));
    const masterFrom = this.master;
    this.master += Math.max(-dt / 0.12, Math.min(dt / 0.06, (f.running ? 1 : 0) - this.master));

    // The motors.
    this.together(dt);
    let rubbing = 0;
    for (let k = 0; k < AXES; k++) {
      const v = Math.abs(this.speed[k]!);
      const slips = f.slip[k]! > 0;
      // A motor that has to push sounds a little fuller.
      const push = 1 + 0.4 * Math.min(1, Math.abs(this.pull[k]!) / 50000);
      const to = (hum(k, v, f.amps[k]!) * push * (slips ? 2.5 : 1) * this.motion) / COIL_POWER[k]!;
      const from = this.level[k]!;
      this.level[k] = to;
      if (k < 3) rubbing += (v / (k === 2 ? 500 : 1500)) * (k === 2 ? 0.7 : 1);
      if (from === 0 && to === 0) continue;
      const table = slips ? SLIP : COILS[k]!;
      const inc = v / 4 / rate;
      let ph = this.phase[k]!;
      for (let i = 0; i < STEP; i++) {
        ph += inc;
        if (ph >= 1) ph -= Math.floor(ph);
        const x = ph * 2048;
        const j = x | 0;
        one[i] = (table[j]! + (table[j + 1]! - table[j]!) * (x - j)) * (from + ((to - from) * i) / STEP);
        bodyIn[i]! += one[i]!;
      }
      this.phase[k] = ph;
      this.put(k, BARE);
    }

    // Belts, bearings and rods: noise with the speed. The head and the frame give it.
    const beltTo = loud(50) * 3 * Math.min(1.6, rubbing) ** 1.2 * this.motion;
    if (beltTo > 1e-6 || this.belt > 1e-6) {
      for (let i = 0; i < STEP; i++) {
        const x = pink[(this.from * 3 + i) & mask]!;
        this.beltLow += 0.16 * (x - this.beltLow);
        this.beltHigh += 0.02 * (this.beltLow - this.beltHigh);
        one[i] = (this.beltLow - this.beltHigh) * (this.belt + ((beltTo - this.belt) * i) / STEP);
        bodyIn[i]! += one[i]! * 0.35;
      }
      this.put(HEAD, 1);
    }
    this.belt = beltTo;

    // Blows: a motor that stops short, the nozzle on the plate.
    if (this.bump !== 0 || this.slap !== 0 || this.burst > 1e-4) {
      const g = this.motion;
      // A head on belts gives a dull blow: more of it to the low resonances.
      bodyIn[0]! += this.bump * 0.6 * g;
      plateIn[0]! += (this.slap * 28 + this.bump * 12) * g;
      this.bump = this.slap = 0;
      for (let i = 0; i < STEP; i++) {
        const x = noise[(this.from + i) & mask]! * this.burst * 0.02 * g;
        this.burst *= 1 - 1 / (0.004 * rate);
        bodyIn[i]! += x;
        plateIn[i]! += x;
      }
      if (this.burst < 1e-4) this.burst = 0;
    }
    // Speeding up and slowing down pull at the frame.
    const shove = (this.pull[0]! + this.pull[1]! * 0.6) * 3e-8 * this.motion;
    if (shove !== 0) for (let i = 0; i < STEP; i++) bodyIn[i]! += shove;

    // The servo of the levelling probe: small plastic gears, then the stop.
    if (this.servo.left > 0 || this.servo.level > 1e-4) {
      const to = this.servo.left > 0 ? loud(52) : 0;
      const was = this.servo.left;
      this.servo.left -= dt * f.rate;
      if (was > 0 && this.servo.left <= 0) this.burst = Math.max(this.burst, 0.3);
      for (let i = 0; i < STEP; i++) {
        this.servo.level += (to - this.servo.level) * 0.004;
        this.servo.phase = (this.servo.phase + (430 + 60 * noise[this.from]!) / rate) % 1;
        one[i] = (this.servo.phase * 2 - 1 + noise[(this.from * 5 + i) & mask]! * 0.6) * this.servo.level * this.motion;
      }
      this.put(SERVO, 1);
    }

    // The buzzer.
    if (this.buzz.hz > 20 || this.buzz.level > 1e-5) {
      const to = this.buzz.hz > 20 && heard ? loud(66) : 0;
      const inc = this.buzz.hz / rate;
      const raw = plateRaw;
      for (let i = 0; i < STEP; i++) {
        this.buzz.level += (to - this.buzz.level) * 0.008;
        this.buzz.phase += inc;
        if (this.buzz.phase >= 1) this.buzz.phase -= 1;
        const x = this.buzz.phase * 2048;
        const j = x | 0;
        raw[i] = PULSE[j]! * this.buzz.level;
        one[i] = raw[i]! * 0.12;
      }
      this.piezo.run(raw, one, STEP);
      this.put(BUZZ, 1);
    }

    // The fans, whose speed follows the machine's clock too.
    for (let k = 0; k < MAX_FANS; k++) {
      const v = FANS[FAN_NAMES[k]!];
      const a = this.fans[k]!;
      if (f.running) a.speed = spin(a.speed, f.duty[k]!, v, dt * f.rate);
      if (a.speed < 0.02) {
        a.tone = a.air = 0;
        continue;
      }
      a.drift += -a.drift * dt * 1.5 + (this.random() - 0.5) * 0.06 * Math.sqrt(dt);
      a.gust += -a.gust * dt * 6 + (this.random() - 0.5) * 1.1 * Math.sqrt(dt);
      const now = blow(v, a.speed);
      const tone = (now.tone / TURN_POWER[k]!) * (1 + a.gust * 0.3);
      const air = now.air * AIR * (1 + a.gust);
      const inc = (v.hz * a.speed * (1 + 0.02 * a.drift)) / rate;
      const lo = Math.min(0.5, (6.28 * v.air[0] * a.speed) / rate);
      const hi = Math.min(0.9, 1 - Math.exp((-6.28 * v.air[1] * Math.sqrt(a.speed)) / rate));
      const table = TURNS[k]!;
      let { phase, low, high } = a;
      const at = this.from + a.from;
      for (let i = 0; i < STEP; i++) {
        phase += inc;
        if (phase >= 1) phase -= 1;
        const x = phase * 4096;
        const j = x | 0;
        const t = i / STEP;
        const n = pink[(at + i) & mask]!;
        low += lo * (n - low);
        high += hi * (n - low - high);
        one[i] = (table[j]! + (table[j + 1]! - table[j]!) * (x - j)) * (a.tone + (tone - a.tone) * t) + high * (a.air + (air - a.air) * t);
        bodyIn[i]! += one[i]! * 0.12;
      }
      a.phase = phase;
      a.low = low;
      a.high = high;
      a.tone = tone;
      a.air = air;
      this.put(FAN + k, 1);
    }

    // Electronics: the hum of the supply, and the choppers of the drivers as a trace of hiss.
    const amps = f.amps[0]! + f.amps[1]! + f.amps[2]! + f.amps[3]!;
    const hissTo = loud(27) * Math.min(1, amps / 3);
    for (let i = 0; i < STEP; i++) {
      const n = noise[(this.from * 7 + i) & mask]!;
      this.hissLow += 0.5 * (n - this.hissLow);
      this.hum += 100 / rate;
      if (this.hum >= 1) this.hum -= 1;
      const h = Math.abs(this.hum * 2 - 1) * 2 - 1;
      one[i] = (n - this.hissLow) * (this.hiss + ((hissTo - this.hiss) * i) / STEP) * 2 + h * h * h * loud(36);
    }
    this.hiss = hissTo;
    this.put(WHOLE, 1);

    // Frame and bed ring; both are heard from the whole printer.
    this.body.run(bodyIn, rung, STEP);
    this.plate.run(plateIn, struck, STEP);
    const wl = this.pan[WHOLE * 2]!;
    const wr = this.pan[WHOLE * 2 + 1]!;
    // Door and lid keep the high tones in.
    const keep = 1 - 0.24 * this.closed;
    const pass = 1 - 0.7 * this.closed;
    const a = 1 - Math.exp((-6.28 * 900) / rate);
    let [dl, dr] = [this.dull[0]!, this.dull[1]!];
    for (let i = 0; i < STEP; i++) {
      dl += a * (inL[i]! - dl);
      dr += a * (inR[i]! - dr);
      const all = rung[i]! + struck[i]!;
      outL[i]! += dl * keep + (inL[i]! - dl) * pass + all * wl;
      outR[i]! += dr * keep + (inR[i]! - dr) * pass + all * wr;
      wet[i] = (outL[i]! + outR[i]!) * 0.5;
    }
    this.dull[0] = dl;
    this.dull[1] = dr;
    this.room.run(wet, outL, outR, STEP, 0.22);
    for (let i = 0; i < STEP; i++) {
      const g = (masterFrom + ((this.master - masterFrom) * i) / STEP) * GAIN;
      outL[i] = soft(outL[i]! * g);
      outR[i] = soft(outR[i]! * g);
    }
  }

  /** Send the sound in `one` from a place to the ears, through the chamber if it is inside. */
  private put(place: number, gain: number): void {
    const l = this.pan[place * 2]! * gain;
    const r = this.pan[place * 2 + 1]! * gain;
    const [a, b] = INSIDE[place] ? [this.inL, this.inR] : [this.outL, this.outR];
    for (let i = 0; i < STEP; i++) {
      a[i]! += this.one[i]! * l;
      b[i]! += this.one[i]! * r;
    }
  }
}

/** Brings the filtered noise of a fan to an effective value of 1, about. */
const AIR = 4;
const plateRaw = new Float32Array(STEP);
/** The level of the whole. */
const GAIN = 2.2;

/** Straight up to 0.7, then bending towards 1: loud moments stay whole and never clip. */
export function soft(x: number): number {
  const a = Math.abs(x);
  if (a <= 0.7) return x;
  return Math.sign(x) * (0.7 + 0.3 * Math.tanh((a - 0.7) / 0.3));
}
