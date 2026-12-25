// Waits with a bound, in seconds of this computer.
// SPDX-License-Identifier: GPL-2.0-or-later

export class TimeoutError extends Error {}

export const now = (): number => performance.now() / 1000;

/** The value of `ready` as soon as it is neither false, null nor undefined. */
export async function until<T>(what: string, ready: () => T | Promise<T>, seconds: number, every = 0.05): Promise<Exclude<T, false | null | undefined>> {
  const end = now() + seconds;
  for (;;) {
    const got = await ready();
    if (got !== false && got !== null && got !== undefined) return got as Exclude<T, false | null | undefined>;
    if (now() > end) throw new TimeoutError(`${what}: not within ${seconds} s`);
    await Bun.sleep(every * 1000);
  }
}

/** `work`, or a TimeoutError after `seconds`. The work itself is not stopped. */
export async function within<T>(what: string, work: Promise<T>, seconds: number): Promise<T> {
  let timer: Timer | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, fail) => {
        timer = setTimeout(() => fail(new TimeoutError(`${what}: not within ${seconds} s`)), seconds * 1000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
