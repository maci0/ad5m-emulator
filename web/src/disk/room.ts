// Whether this browser takes that many bytes more.
// SPDX-License-Identifier: GPL-2.0-or-later

const ASKED = 'ad5m-room';

/** The printer's disk with Forge-X 1.4.2 on it: 990 MB. */
export const FORGE_X_DISK = 1e9;

/**
 * Asks for a file of that size and drops it. In a private window Chromium reports 10 GiB, but gives a site a third of
 * 15 to 20 % of the memory (storage/browser/quota/quota_settings.cc). There a yes costs half a second per GB, and that
 * much memory meanwhile. Where no such file can be made, as in a private window of WebKit, the browser's own figure
 * counts. null: it gives none.
 */
export async function takes(bytes: number, storage: Partial<Pick<StorageManager, 'estimate' | 'getDirectory'>> | undefined = navigator.storage): Promise<boolean | null> {
  const says = await storage?.estimate?.().catch(() => null);
  if (!storage?.getDirectory || !says) return null;
  if ((says.quota ?? 0) - (says.usage ?? 0) < bytes) return false;
  try {
    const dir = await storage.getDirectory();
    const name = `${ASKED}-${crypto.randomUUID()}`;
    const file = await dir.getFileHandle(name, { create: true });
    try {
      const out = await file.createWritable();
      try {
        await out.truncate(bytes);
      } finally {
        await out.abort().catch(() => {});
      }
    } finally {
      await dir.removeEntry(name).catch(() => {});
    }
  } catch (e) {
    return !(e instanceof DOMException && e.name === 'QuotaExceededError');
  }
  return true;
}
