// Versioned binary WebSocket frame protocol for the native twin bridge.
// Frame header: [version: u8][type: u8][flags: u16 LE][length: u32 LE][payload...]
// SPDX-License-Identifier: GPL-2.0-or-later

export const BRIDGE_PROTO_VERSION = 1;
export const FRAME_HEADER_SIZE = 8;
/** Close code: the machine has ended. Any other code means that the connection was lost. */
export const CLOSE_ENDED = 4000;

export const FrameType = {
  // Server -> Client
  SNAPSHOT: 1,      // raw Ad5mTwinState (272 B, 256 B from older bridges) + timeRatio f32 LE (4 B)
  DEP_RECORDS: 2,   // dropped: u32 LE, count: u32 LE, count * Ad5mDepRecord (32 B)
  UART_RECORDS: 3,  // dropped: u32 LE, count: u32 LE, count * Ad5mUartRecord (8 B)
  MMIO_RECORDS: 4,  // dropped: u32 LE, count: u32 LE, count * Ad5mMmioRecord (16 B)
  FB_DIRTY: 5,      // fbSeq: u32 LE, x: u16, y: u16, w: u16, h: u16, w*h*4 RGBA bytes
  CONSOLE_OUT: 6,   // raw bytes from ttyS3
  MMIO_DESC: 7,     // count: u32 LE, count * Ad5mMmioDesc (40 B)
  MMIO_COUNTS: 8,   // raw Ad5mMmioCount[256] (2048 B)
  DRAM_HEAT: 9,     // raw uint8_t[4096]
  WAITS: 10,        // UTF-8: why the machine stands still, empty when it goes on
  ERROR: 15,        // UTF-8 message

  // Client -> Server
  COMMAND: 16,      // raw Ad5mCmdRecord (32 B)
  CONSOLE_IN: 17,   // raw bytes to ttyS3
  REQUEST_FB: 18,   // empty payload: force full framebuffer send
} as const;

export type FrameTypeCode = (typeof FrameType)[keyof typeof FrameType];

export function encodeFrame(type: FrameTypeCode, payload: Uint8Array, flags = 0): Uint8Array {
  const out = new Uint8Array(FRAME_HEADER_SIZE + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, BRIDGE_PROTO_VERSION);
  dv.setUint8(1, type);
  dv.setUint16(2, flags, true);
  dv.setUint32(4, payload.byteLength, true);
  out.set(payload, FRAME_HEADER_SIZE);
  return out;
}

export interface DecodedFrame {
  version: number;
  type: number;
  flags: number;
  payload: Uint8Array;
}

export function decodeFrame(data: Uint8Array): DecodedFrame | null {
  if (data.byteLength < FRAME_HEADER_SIZE) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const version = dv.getUint8(0);
  if (version !== BRIDGE_PROTO_VERSION) return null;
  const type = dv.getUint8(1);
  const flags = dv.getUint16(2, true);
  const length = dv.getUint32(4, true);
  if (data.byteLength < FRAME_HEADER_SIZE + length) return null;
  return {
    version,
    type,
    flags,
    payload: data.subarray(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + length),
  };
}
