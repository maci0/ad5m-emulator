// Mirror of qemu/overlay/include/hw/ad5m/twin_state.h (ABI 1).
// Replaced by scripts/gen-twin-layout.ts output when feat/panels merges.
// SPDX-License-Identifier: GPL-2.0-or-later

export const AD5M_TWIN_MAGIC = 0x4d354441;
export const AD5M_TWIN_ABI = 1;
export const AD5M_TWIN_REGION_SIZE = 8 * 1024 * 1024;

export const AD5M_FB_WIDTH = 800;
export const AD5M_FB_HEIGHT = 480;
export const AD5M_FB_BYTES = AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4;

export const AD5M_DEP_RING_LEN = 65536;
export const AD5M_UART_RING_LEN = 65536;
export const AD5M_MMIO_RING_LEN = 16384;
export const AD5M_CMD_RING_LEN = 256;
export const AD5M_MMIO_REGIONS = 256;
export const AD5M_DRAM_PAGES = 4096;

export const HEADER_SIZE = 48;
export const STATE_SIZE = 256;
export const MMIO_COUNT_SIZE = 8;
export const MMIO_DESC_SIZE = 40;
export const DEP_RECORD_SIZE = 32;
export const UART_RECORD_SIZE = 8;
export const MMIO_RECORD_SIZE = 16;
export const CMD_RECORD_SIZE = 32;

export const HEADER_OFF = {
  magic: 0,
  abi: 4,
  region_size: 8,
  off_state: 12,
  off_mmio_count: 16,
  off_mmio_desc: 20,
  off_dram_heat: 24,
  off_dep_ring: 28,
  off_uart_ring: 32,
  off_mmio_ring: 36,
  off_cmd_ring: 40,
  off_fb: 44,
} as const;

export const STATE_OFF = {
  seq: 0,
  boot_stage: 4,
  vtime_ns: 8,
  insns_total: 16,
  motor_steps: 24,
  motor_step_hz: 56,
  motor_current_a: 72,
  motor_enabled: 88,
  motor_stalled: 92,
  pos_x: 96,
  pos_y: 104,
  pos_z: 112,
  filament_mm: 120,
  temp_hotend: 128,
  temp_bed: 132,
  temp_chamber: 136,
  temp_ambient: 140,
  duty_hotend: 144,
  duty_bed: 148,
  power_w: 152,
  fan_part: 156,
  fan_heatbreak: 160,
  fan_chamber: 164,
  fan_internal: 168,
  fan_external: 172,
  fan_pcb: 176,
  led_chamber: 180,
  lcd_backlight: 184,
  servo_deg: 188,
  weight_g: 192,
  tvoc_ppm: 196,
  accel_g: 200,
  buzzer_hz: 212,
  inputs: 216,
  faults: 220,
  fb_seq: 224,
  dep_head: 228,
  dep_dropped: 232,
  uart_head: 236,
  mmio_head: 240,
  cmd_head: 244,
  cmd_tail: 248,
  features: 252,
} as const;

export const CMD_OP = {
  nop: 0,
  touch: 1,
  fault: 2,
  input: 3,
  ambient: 4,
  bedTilt: 5,
  mmioTrace: 6,
  reset: 7,
} as const;

export interface TwinHeader {
  magic: number;
  abi: number;
  regionSize: number;
  offState: number;
  offMmioCount: number;
  offMmioDesc: number;
  offDramHeat: number;
  offDepRing: number;
  offUartRing: number;
  offMmioRing: number;
  offCmdRing: number;
  offFb: number;
}

export function parseHeader(buf: Uint8Array): TwinHeader {
  if (buf.byteLength < HEADER_SIZE) {
    throw new Error(`Twin header too small: ${buf.byteLength}`);
  }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = dv.getUint32(HEADER_OFF.magic, true);
  if (magic !== AD5M_TWIN_MAGIC) {
    throw new Error(`Bad twin magic: 0x${magic.toString(16)}`);
  }
  const abi = dv.getUint32(HEADER_OFF.abi, true);
  if (abi !== AD5M_TWIN_ABI) {
    throw new Error(`Unsupported twin ABI: ${abi}`);
  }
  return {
    magic,
    abi,
    regionSize: dv.getUint32(HEADER_OFF.region_size, true),
    offState: dv.getUint32(HEADER_OFF.off_state, true),
    offMmioCount: dv.getUint32(HEADER_OFF.off_mmio_count, true),
    offMmioDesc: dv.getUint32(HEADER_OFF.off_mmio_desc, true),
    offDramHeat: dv.getUint32(HEADER_OFF.off_dram_heat, true),
    offDepRing: dv.getUint32(HEADER_OFF.off_dep_ring, true),
    offUartRing: dv.getUint32(HEADER_OFF.off_uart_ring, true),
    offMmioRing: dv.getUint32(HEADER_OFF.off_mmio_ring, true),
    offCmdRing: dv.getUint32(HEADER_OFF.off_cmd_ring, true),
    offFb: dv.getUint32(HEADER_OFF.off_fb, true),
  };
}
