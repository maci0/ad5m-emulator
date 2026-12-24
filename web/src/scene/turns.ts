// How the filament lies on its spool: turns side by side with uneven gaps, some
// higher than others, a step to the next turn once around, and here and there a
// turn that crosses over its neighbours. Drawn from fixed noise, so a layer is
// always the same. Judged by photos of new 1 kg spools of yellow, blue and red PLA.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Filament, and the drop of one layer into the grooves of the next, mm. */
export const THICK = 1.75;
export const LAYER = THICK * Math.sqrt(0.75);
/** Turns of a layer, which make one more place side by side than turns. */
export const TURNS = 31;
/** Middle of the outermost turns, from the middle of the spool, mm. */
export const EDGE = 28;

export interface Turn {
  /** Across the spool, from the flange where the layer began, 0 to 2 EDGE mm. */
  at: number;
  /** Above the cylinder of its layer, mm. A layer begins one LAYER lower, as the end of the one below. */
  lift: number;
}

const smooth = (x: number): number => {
  const k = Math.min(1, Math.max(0, x));
  return k * k * (3 - 2 * k);
};

/** Fixed random number from 0 to 1. */
function hash(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x3c6ef372, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 13), 0x297a2d39);
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
}

/** Smooth noise from -1 to 1 along `x`. */
export function noise(seed: number, x: number): number {
  const i = Math.floor(x);
  const a = hash(seed, i);
  return 2 * (a + (hash(seed, i + 1) - a) * smooth(x - i)) - 1;
}

/** Part of a turn in which the strand climbs from one layer to the next, at the flange. */
const CLIMB = 0.15;

/** One layer. `t` counts its turns from the flange where it began, 0 to TURNS. */
export class Layer {
  /** Middle of each place across the spool. */
  private readonly places: number[] = [0];
  /** Where the step to the next place is, as a part of the turn. */
  private readonly step: number;
  /** The turn that was laid over its neighbours, and how far around it lies there. */
  readonly loose: { from: number; to: number };

  constructor(private readonly seed: number) {
    // Most turns touch. The room that is left over gathers in a few gaps.
    const gaps = Array.from({ length: TURNS }, (_, i) => hash(seed + 11, i) ** 5 + 0.02);
    const left = 2 * EDGE - TURNS * THICK;
    const sum = gaps.reduce((a, b) => a + b, 0);
    gaps.forEach((g) => this.places.push(this.places.at(-1)! + THICK + (g / sum) * left));
    this.step = 0.2 + 0.6 * hash(seed, 1);
    const from = 5 + Math.floor((TURNS - 12) * hash(seed, 2)) + hash(seed, 3);
    this.loose = { from, to: from + 0.42 };
  }

  at(t: number): Turn {
    const { seed, places } = this;
    // The step wanders slowly around the spool from turn to turn.
    const s = t + this.step + 0.07 * noise(seed + 21, t / 12) + 0.012 * (t - TURNS / 2);
    const n = Math.min(TURNS - 1, Math.max(0, Math.floor(s)));
    const k = smooth((s - n - 1 + 0.11) / 0.11);
    const [a, b] = [places[n]!, places[n + 1]!];
    // On its way to the next place a strand climbs a little over the one below.
    let at = a + (b - a) * k;
    let lift = 0.05 * noise(seed + 31, t * 7) + 0.07 * noise(seed + 41, t * 1.7) + 0.16 * 4 * k * (1 - k);
    lift -= LAYER * (1 - smooth(t / CLIMB));
    // The first turns lie at the flange and do not wander.
    const free = Math.min(1, t, TURNS - t);
    at += 0.05 * free * noise(seed + 51, t * 5);
    // Crossing: up over the next turn, into the groove behind it, and back.
    const { from, to } = this.loose;
    if (t > from && t < to) {
      const over = 1.5 * THICK * smooth(Math.min(t - from, to - t) / 0.13);
      const near = [1, 2, 3].map((i) => over - i * THICK).filter((d) => Math.abs(d) < THICK);
      const clear = Math.max(0, ...near.map((d) => Math.sqrt(THICK * THICK - d * d)));
      lift = lift * (1 - smooth(over / THICK)) + clear;
      // Towards what was laid before it, which stays when it goes.
      at -= over;
    }
    return { at, lift };
  }
}

const made: Layer[] = [];
/** Even and odd layers differ; two of one kind are never seen at once. */
export const layerOf = (n: number): Layer => (made[n % 2] ??= new Layer(100 + 7 * (n % 2)));

/** Places around the spool where turns are worked out. */
export const AROUND = 128;
const toned: Float32Array[] = [];
const placed: Float32Array[] = [];
/**
 * How bright a turn is as a whole, 1 on average, at every place of an even or
 * odd layer. Gaps are dark, what lies high is light. Smoothed over about three
 * turns, so it is still seen from where single turns are finer than a pixel,
 * and makes no pattern with the pixels.
 */
export function tones(kind: number): Float32Array {
  return (toned[kind % 2] ??= (() => {
    const lies = layerOf(kind);
    const rows = Array.from({ length: TURNS * AROUND + 1 }, (_, i) => lies.at(i / AROUND));
    placed[kind % 2] = Float32Array.from(rows, (r) => r.at);
    const raw = rows.map(({ at, lift }, i) => {
      const next = rows[i + AROUND];
      const gap = next ? Math.min(THICK, Math.max(0, next.at - at - THICK)) : 0;
      return 0.2 * Math.max(0, lift / THICK) - (1.8 * gap) / (THICK + gap) + 0.09 * noise(kind + 960, (i / AROUND) * 0.43);
    });
    const soft = raw.map((_, i) => {
      let [sum, weight] = [0, 0];
      for (let k = -3; k <= 3; k++) {
        const v = raw[i + k * AROUND];
        const w = Math.exp((-k * k) / 2);
        if (v !== undefined) [sum, weight] = [sum + w * v, weight + w];
      }
      return sum / weight;
    });
    const mean = soft.reduce((a, b) => a + b, 0) / soft.length;
    return Float32Array.from(soft, (v) => 1 + v - mean);
  })());
}

/** The tone at an angle, a part of a turn from 0 to 1, and a place across the layer as in `Turn.at`. */
export function toneAt(kind: number, angle: number, at: number): number {
  const all = tones(kind);
  const places = placed[kind % 2]!;
  const i = Math.round(angle * AROUND) % AROUND;
  let best = i;
  for (let k = i + AROUND; k < places.length; k += AROUND) if (Math.abs(places[k]! - at) < Math.abs(places[best]! - at)) best = k;
  return all[best]!;
}

/** Rows of the picture of the faces beside the flanges: layers between core and rim. */
export const LEVELS = 40;
export const AROUND_ENDS = 512;
/** Most that a turn there stands back from the flange or out of its place, mm. */
export const BACK = 1.4;
export const OUT = 0.5;

/**
 * The faces beside the flanges show one turn of each layer: at the flange, or
 * where the layer has left it or not reached it, the one beside. Two halves for
 * the two flanges; per layer and angle how far the turn stands out of its place
 * towards the rim, how far back from the flange, and half the tone, as in `tones`.
 */
export function ends(): Uint8Array {
  const px = new Uint8Array(AROUND_ENDS * LEVELS * 2 * 4);
  for (let level = 0; level < LEVELS; level++) {
    const l = new Layer(300 + level);
    for (const far of [0, 1]) {
      // A layer that begins at one flange ends at the other.
      const last = (level + far) % 2 === 1;
      for (let i = 0; i < AROUND_ENDS; i++) {
        const f = (i + 0.5) / AROUND_ENDS;
        const turn = l.at(last ? TURNS - 1 + f : f);
        // Pressed against the flange by the layers over it, the strand gives back a part of the way.
        const back = 0.55 * (last ? 2 * EDGE - turn.at : turn.at) + 0.12 * (1 + noise(level + 700, f * 9 + far * 31));
        // Neighbouring layers bulge together, and each a little on its own. Ends of the noise meet after one turn.
        const ring = (seed: number, n: number) => {
          const k = smooth((f - 0.8) / 0.2);
          return noise(seed, f * n) * (1 - k) + noise(seed, (f - 1) * n) * k;
        };
        const out = Math.max(0, turn.lift) * 0.6 + 0.16 * ring(800 + level + far * 50, 5) + 0.2 * ring(900 + Math.floor(level / 4) + far * 50, 3);
        const o = 4 * ((far * LEVELS + level) * AROUND_ENDS + i);
        px[o] = Math.round(255 * Math.min(1, Math.max(0, out / (2 * OUT) + 0.5)));
        px[o + 1] = Math.round(255 * Math.min(1, Math.max(0, back / BACK)));
        const tone = 1 + 0.09 * ring(1000 + Math.floor(level / 3) + far * 50, 4) + 0.05 * ring(1100 + level + far * 50, 3);
        px[o + 2] = Math.round(127.5 * tone);
        px[o + 3] = 255;
      }
    }
  }
  return px;
}
