// What this page stores must last as long as its window.
// SPDX-License-Identifier: GPL-2.0-or-later

const EVERY_MS = 4 * 60_000;

/**
 * Chromium 161 loses the files of a private window that nothing has touched for 10 minutes: the stick, a saved printer.
 * One access to any of them keeps all; getDirectory() alone is none. Call it once; it goes on until the page closes.
 */
export function keepFiles(storage: Partial<Pick<StorageManager, 'getDirectory'>> | undefined = navigator.storage, everyMs = EVERY_MS): void {
  if (!storage?.getDirectory) return;
  const touch = async () => {
    for await (const _ of (await storage.getDirectory!()).keys()) return;
  };
  // A browser that stores nothing refuses each time.
  setInterval(() => void touch().catch(() => {}), everyMs);
}
