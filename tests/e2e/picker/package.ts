// A made-up package for the stick, for the test page and its server.
// SPDX-License-Identifier: GPL-2.0-or-later

export const PACKAGE = {
  label: 'Forge-X 0.0.1',
  name: 'Adventurer5MPro-ForgeX-0.0.1.tgz',
  size: 3_000_000,
  sha256: 'b0101ca17bcf5364791cd08af06efd0d6cea3c69ad7f084a9bc3d8332ae4c487',
  link: 'https://github.com/release.tgz',
  by: 'Somebody',
  keep: true,
};

/** Every 4 KiB differ, so bytes in the wrong place are noticed. */
export function packageBytes(): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(PACKAGE.size);
  const words = new Uint32Array(out.buffer);
  for (let i = 0; i < words.length; i++) words[i] = Math.imul(i, 2654435761);
  return out;
}
