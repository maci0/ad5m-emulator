// For tests: files that look like programs.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The start of a program for a system. */
export function headerOf(system: string): Uint8Array {
  const v = new DataView(new ArrayBuffer(256));
  if (system === 'linux-x64') {
    v.setUint32(0, 0x7f454c46);
    v.setUint16(18, 62, true);
  } else if (system === 'windows-x64') {
    v.setUint16(0, 0x4d5a);
    v.setUint32(60, 128, true);
    v.setUint32(128, 0x50450000);
    v.setUint16(132, 0x8664, true);
  } else {
    v.setUint32(0, 0xfeedfacf, true);
    v.setUint32(4, system === 'macos-arm64' ? 0x0100000c : 0x01000007, true);
  }
  return new Uint8Array(v.buffer);
}
