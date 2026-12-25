// Numbers for the random tests: the same seed gives the same cases. Mulberry32,
// public domain, by Tommy Ettinger. Print the seed of a failed case.
// SPDX-License-Identifier: GPL-2.0-or-later

export class Random {
  private state: number;

  constructor(readonly seed: number | string) {
    this.state = Number(Bun.hash.xxHash32(String(seed)));
  }

  private word(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), this.state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }

  /** From 0 up to, not with, 1. */
  random(): number {
    return this.word() / 2 ** 32;
  }

  uniform(low: number, high: number): number {
    return low + (high - low) * this.random();
  }

  /** `bits`: 1 to 32. */
  getrandbits(bits: number): number {
    if (!(bits >= 1 && bits <= 32)) throw new RangeError(`${bits} bits`);
    return this.word() >>> (32 - bits);
  }

  /** randrange(stop) or randrange(start, stop, step); `stop` is not reached. */
  randrange(start: number, stop?: number, step = 1): number {
    if (stop === undefined) return this.randrange(0, start);
    const count = Math.ceil((stop - start) / step);
    if (!(count >= 1 && count <= 2 ** 32)) throw new RangeError(`from ${start} to ${stop} by ${step}`);
    return start + step * Math.floor(this.random() * count);
  }

  /** `last` is one of the values. */
  randint(first: number, last: number): number {
    return this.randrange(first, last + 1);
  }

  choice<T>(from: readonly T[]): T {
    return from[this.randrange(from.length)]!;
  }

  randbytes(size: number): Buffer {
    const out = Buffer.alloc(size);
    for (let i = 0; i < size; i++) out[i] = this.getrandbits(8);
    return out;
  }
}
