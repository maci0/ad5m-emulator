// Shared visibility guard so panels do no work while hidden.
// SPDX-License-Identifier: GPL-2.0-or-later

export function isHostVisible(host: HTMLElement): boolean {
  if (typeof document !== 'undefined' && document.hidden) return false;
  return host.offsetParent !== null || host.getClientRects().length > 0;
}

export function fmtHex(val: number, width = 8): string {
  return '0x' + (val >>> 0).toString(16).toUpperCase().padStart(width, '0');
}

/** `v` with `digits` decimals, and no minus before a rounded 0. */
export const fmtFixed = (v: number, digits: number): string => (Number(v.toFixed(digits)) + 0).toFixed(digits);

export function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) === 0 ? 0 : 1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes % 1024 === 0 ? 0 : 1)} KiB`;
  return `${bytes} B`;
}
