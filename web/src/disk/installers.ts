// Packages that the printer installs from a USB stick, and where this page
// gets them. Each is checked as a whole before it goes on the stick.
// SPDX-License-Identifier: GPL-2.0-or-later

import { fetchBytes, type FetchBytesOptions, sha256Hex } from '../fetch-bytes';

export interface Installer {
  label: string;
  /** On the stick. The printer goes by it. */
  name: string;
  size: number;
  sha256: string;
  /** A page may load it from here, else null. */
  url: string | null;
  /** For the visitor's own download, where no page may load it or that failed. */
  link?: string;
  /** Who made it, if neither FlashForge nor we did. */
  by?: string;
  /** Kept in this browser once it is here: nobody else keeps it for the visitor. */
  keep?: boolean;
}

/** Name to address of those that this computer serves: see tools/local-site.config.ts. */
const LOCAL: Readonly<Record<string, string>> = {};

/**
 * Directory of Forge-X on this site. Not set if the build could not get the package, see packs.ts forge-x. GitHub sends
 * the files of a release without CORS headers, so no page can load it from there.
 */
const FORGE_X_DIR: unknown = import.meta.env['VITE_FORGE_X'];

const ARCHIVE = 'https://raw.githubusercontent.com/maci0/ff5adm-fw-archive/93730a6e6936632ea4c2c8ca62b6a869023a7420/blobs/stock/';

export const FORGE_X = {
  label: 'Forge-X 1.4.2',
  name: 'Adventurer5MPro-ForgeX-1.4.2.tgz',
  size: 76_115_456,
  sha256: '7b1c9f3849d39acfdaa7aa1ee526045e1b85f7c1f7d890e2d6432cb2c2da7992',
  link: 'https://github.com/DrA1ex/ff5m/releases/download/1.4.2/Adventurer5MPro-ForgeX-1.4.2.tgz',
  by: 'Alexander K',
} as const;

const official = (version: string, size: number, sha256: string): Installer => {
  const name = `Adventurer5MPro-${version}.tgz`;
  return { label: `Official ${version}`, name, size, sha256, url: LOCAL[name] ?? ARCHIVE + name };
};

export const INSTALLERS: readonly Installer[] = [
  official('5.2.0', 68_679_680, '9ed6db598580073613f80dad030114e0f69c3485138f09c9aa9bfb9caf880778'),
  official('5.1.9', 68_515_840, 'f024772c23032377bc961bc4e999544cb44a7a15c654b3af354b2deb7d00890a'),
  {
    ...FORGE_X,
    url: LOCAL[FORGE_X.name] ?? (typeof FORGE_X_DIR === 'string' && FORGE_X_DIR !== '' ? FORGE_X_DIR + FORGE_X.name : null),
    keep: LOCAL[FORGE_X.name] === undefined,
  },
];

export async function loadInstaller({ url, size, sha256, label }: Installer, o: Pick<FetchBytesOptions, 'signal' | 'onProgress' | 'onTrouble' | 'fetch' | 'retryAfterMs'> = {}): Promise<Blob> {
  if (url === null) throw new Error(`${label} cannot be loaded by this page.`);
  return new Blob([await fetchBytes(url, { ...o, size, sha256, what: label, triesIfDamaged: 2 })]);
}

/** Why `file` is not this package, or null. */
export async function notInstaller({ label, name, size, sha256 }: Installer, file: Blob): Promise<string | null> {
  if (file.size !== size) return `This is not ${name}: it has ${file.size.toLocaleString('en')} bytes, the package has ${size.toLocaleString('en')}.`;
  let data: ArrayBuffer;
  try {
    data = await file.arrayBuffer();
  } catch {
    return 'The file can no longer be read. Choose it again.';
  }
  return await sha256Hex(new Uint8Array(data)) === sha256 ? null : `The file has the size of ${label}, but not its content. Download it again.`;
}
