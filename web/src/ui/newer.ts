// The page of ad5m-emulator tells when a newer version of that program is out.
// The program finds out (tools/update.ts); the page only asks it.
// SPDX-License-Identifier: GPL-2.0-or-later

const EVERY_MS = 30 * 60_000;
/** The answer of the internet can come after the page. */
const FIRST_MS = 20_000;

/** What `update.json` says, or null. */
export function newerOf(answer: unknown): string | null {
  const newer = typeof answer === 'object' && answer !== null && 'newer' in answer ? answer.newer : null;
  return typeof newer === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(newer) ? newer : null;
}

export const newerText = (version: string): string => `ad5m-emulator ${version} is out. To install it, in a terminal: ad5m-emulator update`;

/** Calls `show` with the version once there is a newer version. Does nothing on a page that no such program serves. */
export function watchNewer(show: (version: string) => void): void {
  const { AD5M_LOCAL: local } = globalThis as { AD5M_LOCAL?: { updates?: boolean } };
  if (!local?.updates) return;
  let first = true;
  const ask = async () => {
    try {
      const newer = newerOf(await (await fetch('./update.json')).json());
      if (newer !== null) return show(newer);
    } catch {
      // The program has ended, or says it later.
    }
    setTimeout(() => void ask(), first ? FIRST_MS : EVERY_MS);
    first = false;
  };
  void ask();
}
