// The address that starts the real firmware without a click: #run, or
// #run=5.1.9 for that version. Links to a state begin with #state=, see
// twin/share-link.ts, and a machine of this computer is #native=.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The version that is asked for, or null for the one the page offers first; undefined: another address. */
export function runAddress(hash: string): string | null | undefined {
  const m = /^#run(?:=([^#]{1,20}))?$/.exec(hash);
  return m ? m[1] ?? null : undefined;
}
