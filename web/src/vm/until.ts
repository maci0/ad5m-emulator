// Waiting for something that only shows by looking.
// SPDX-License-Identifier: GPL-2.0-or-later

const CLOCK = {
  now: () => performance.now(),
  sleep: (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }),
};

/**
 * Looks every `stepMs` until `there` says yes, for `limitMs` or a little more. The last look comes after the limit: a
 * browser wakes a hidden tab as rarely as once a minute, and what it waits for has long come by then.
 */
export async function until(there: () => boolean, limitMs: number, stepMs: number, { now, sleep } = CLOCK): Promise<boolean> {
  for (const end = now() + limitMs; ;) {
    if (there()) return true;
    if (now() >= end) return false;
    await sleep(stepMs);
  }
}
