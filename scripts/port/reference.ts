// Prints how fast one core is without QEMU, to compare QEMU on computers with
// different processors. Table lookups, branches and integer arithmetic, on the
// same JavaScript engine everywhere: a rough measure, not that of an emulator.
// SPDX-License-Identifier: GPL-2.0-or-later

import { cpus } from 'node:os';

const table = new Int32Array(1 << 16);
let seed = 1;
for (let i = 0; i < table.length; i++) table[i] = seed = (Math.imul(seed, 1103515245) + 12345) | 0;

function round(steps: number): number {
  let x = 1;
  let sum = 0;
  for (let i = 0; i < steps; i++) {
    x = (table[(x ^ i) & 0xffff]! + (x >>> 3)) | 0;
    if (x & 0x40) sum = (sum + x) | 0;
    else sum ^= x << 1;
  }
  return sum;
}

round(20_000_000);
const times: number[] = [];
const sums = new Set<number>();
for (let i = 0; i < 5; i++) {
  const from = performance.now();
  sums.add(round(200_000_000));
  times.push((performance.now() - from) / 1000);
}
times.sort((a, b) => a - b);
console.log(`reference: ${cpus()[0]?.model.trim()}, ${times[0]!.toFixed(3)} to ${times[4]!.toFixed(3)} s, result ${[...sums].join(' ')}`);
