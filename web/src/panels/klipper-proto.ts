// Klipper MCU wire protocol decoder (framing, CRC16-CCITT, sequence, varints,
// and zlib identify dictionary captured from the stream).
//
// Fallback dictionary comes from the stock firmware's identify_dict.json:
// ~/Projects/ad5m-decomp/lab/mcu-rebrew/src/mcu_boot/identify_dict.json (GPL).
// Replaced per port when identify_response chunks are captured from the stream.
// Unknown message IDs are reported as "unknown_<id>" with raw hex.
//
// SPDX-License-Identifier: GPL-2.0-or-later

export const KLIPPER_SYNC = 0x7e;
export const KLIPPER_MIN_LEN = 5;
export const KLIPPER_MAX_LEN = 64;
export const KLIPPER_SEQ_MASK = 0x0f;
const LINE_FEED = 0x0a;
/** Upper half of the sequence byte, MESSAGE_DEST in klippy/msgproto.py. */
const KLIPPER_DEST = 0x10;

export interface KlipperMessageDef {
  id: number;
  name: string;
  format: string;
  params: { name: string; type: string }[];
}

export interface DecodedKlipperFrame {
  port: number;
  dir: 0 | 1;
  seq: number;
  len: number;
  crc: number;
  crcOk: boolean;
  msgId: number | null;
  name: string;
  params: Record<string, number | string>;
  raw: Uint8Array;
  /** A line of plain text instead of a frame: the boot loader of a board speaks before Klipper does. */
  text?: string;
}

export function crc16Ccitt(buf: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < buf.length; i++) {
    let data = (buf[i] ?? 0) ^ (crc & 0xff);
    data ^= (data & 0x0f) << 4;
    data &= 0xff;
    crc = (((data << 8) | (crc >> 8)) ^ (data >> 4) ^ (data << 3)) & 0xffff;
  }
  return crc;
}

/** Decode Klipper VLQ signed/unsigned integer at offset; returns [value, nextOffset]. */
export function decodeVarint(buf: Uint8Array, off: number): [number, number] {
  if (off >= buf.length) return [0, off];
  let c = buf[off++]!;
  let v = c & 0x7f;
  if ((c & 0x60) === 0x60) {
    v |= -0x20;
  }
  while ((c & 0x80) !== 0 && off < buf.length) {
    c = buf[off++]!;
    v = (v << 7) | (c & 0x7f);
  }
  return [v, off];
}

function parseFormat(id: number, format: string): KlipperMessageDef {
  const parts = format.trim().split(/\s+/);
  const name = parts[0] ?? `unknown_${id}`;
  const params: { name: string; type: string }[] = [];
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i]!.indexOf('=');
    if (eq > 0) {
      params.push({ name: parts[i]!.slice(0, eq), type: parts[i]!.slice(eq + 1) });
    }
  }
  return { id, name, format, params };
}

/**
 * Fallback dictionary matching stock identify_dict.json
 * (~/Projects/ad5m-decomp/lab/mcu-rebrew/src/mcu_boot/identify_dict.json).
 */
export const STOCK_IDENTIFY_DICT: {
  commands: Record<string, number>;
  responses: Record<string, number>;
} = {
  commands: {
    'identify offset=%u count=%c': 1,
    'clear_shutdown': 2,
    'emergency_stop': 3,
    'get_uptime': 4,
    'get_clock': 5,
    'finalize_config crc=%u': 6,
    'get_config': 7,
    'allocate_oids count=%c': 8,
    'debug_nop': 9,
    'debug_ping data=%*s': 10,
    'debug_write order=%c addr=%u val=%u': 11,
    'debug_read order=%c addr=%u': 12,
    'set_digital_out pin=%u value=%c': 13,
    'update_digital_out oid=%c value=%c': 14,
    'queue_digital_out oid=%c clock=%u on_ticks=%u': 15,
    'set_digital_out_pwm_cycle oid=%c cycle_ticks=%u': 16,
    'config_digital_out oid=%c pin=%u value=%c default_value=%c max_duration=%u': 17,
    'stepper_stop_on_trigger oid=%c trsync_oid=%c': 18,
    'stepper_get_position oid=%c': 19,
    'reset_step_clock oid=%c clock=%u': 20,
    'set_next_step_dir oid=%c dir=%c': 21,
    'queue_step oid=%c interval=%u count=%hu add=%hi': 22,
    'config_stepper oid=%c step_pin=%c dir_pin=%c invert_step=%c step_pulse_ticks=%u': 23,
    'endstop_query_state oid=%c': 24,
    'endstop_home oid=%c clock=%u sample_ticks=%u sample_count=%c rest_ticks=%u pin_value=%c trsync_oid=%c trigger_reason=%c': 25,
    'config_endstop oid=%c pin=%c pull_up=%c': 26,
    'trsync_trigger oid=%c reason=%c': 27,
    'trsync_set_timeout oid=%c clock=%u': 28,
    'trsync_start oid=%c report_clock=%u report_ticks=%u expire_reason=%c': 29,
    'config_trsync oid=%c': 30,
    'query_analog_in oid=%c clock=%u sample_ticks=%u sample_count=%c rest_ticks=%u min_value=%hu max_value=%hu range_check_count=%c': 31,
    'config_analog_in oid=%c pin=%u': 32,
    'config_spi_shutdown oid=%c spi_oid=%c shutdown_msg=%*s': 33,
    'spi_send oid=%c data=%*s': 34,
    'spi_transfer oid=%c data=%*s': 35,
    'spi_set_bus oid=%c spi_bus=%u mode=%u rate=%u': 36,
    'config_spi_without_cs oid=%c': 37,
    'config_spi oid=%c pin=%u cs_active_high=%c': 38,
    'query_thermocouple oid=%c clock=%u rest_ticks=%u min_value=%u max_value=%u max_invalid_count=%c': 39,
    'config_thermocouple oid=%c spi_oid=%c thermocouple_type=%c': 40,
    'config_pwm_out oid=%c pin=%u cycle_ticks=%u value=%hu default_value=%hu max_duration=%u': 47,
    'queue_pwm_out oid=%c clock=%u value=%hu': 46,
    'tmcuart_send oid=%c write=%*s read=%c': 68,
    'config_tmcuart oid=%c rx_pin=%u pull_up=%c tx_pin=%u bit_time=%u': 69,
    'reset': 75,
  },
  responses: {
    'identify_response offset=%u data=%.*s': 0,
    'starting': 76,
    'is_shutdown static_string_id=%hu': 77,
    'shutdown clock=%u static_string_id=%hu': 78,
    'stats count=%u sum=%u sumsq=%u': 79,
    'uptime high=%u clock=%u': 80,
    'clock clock=%u': 81,
    'config is_config=%c crc=%u is_shutdown=%c move_count=%hu': 82,
    'pong data=%*s': 83,
    'debug_result val=%u': 84,
    'stepper_position oid=%c pos=%i': 85,
    'endstop_state oid=%c homing=%c next_clock=%u pin_value=%c': 86,
    'trsync_state oid=%c can_trigger=%c trigger_reason=%c clock=%u': 87,
    'analog_in_state oid=%c next_clock=%u value=%hu': 88,
    'spi_transfer_response oid=%c response=%*s': 89,
    'thermocouple_result oid=%c next_clock=%u value=%u fault=%c': 90,
    'i2c_read_response oid=%c response=%*s': 91,
    'adxl345_status oid=%c clock=%u query_ticks=%u next_sequence=%hu buffered=%c fifo=%c limit_count=%hu': 92,
    'adxl345_data oid=%c sequence=%hu data=%*s': 93,
    'spi_angle_transfer_response oid=%c clock=%u response=%*s': 94,
    'spi_angle_end oid=%c sequence=%hu': 95,
    'buttons_state oid=%c ack_count=%c state=%*s': -29,
    'tmcuart_response oid=%c read=%*s': -28,
    'counter_state oid=%c next_clock=%u count=%u count_clock=%u': -26,
  },
};

export class KlipperStreamDecoder {
  /** Bytes of the frame in work, for each port and direction: both directions run at the same time. */
  private readonly bufs = new Map<number, number[]>();
  private dict = new Map<number, KlipperMessageDef>();
  private identifyChunks: Uint8Array[] = [];
  dictionarySource: 'stock-fallback' | 'stream' = 'stock-fallback';

  constructor() {
    this.loadDictionary(STOCK_IDENTIFY_DICT, 'stock-fallback');
  }

  /** Replace the dictionary for this port. */
  loadDictionary(
    obj: { commands?: Record<string, number>; responses?: Record<string, number> },
    source: 'stock-fallback' | 'stream' = 'stream',
  ): void {
    this.dict.clear();
    if (obj.commands) {
      for (const [fmt, id] of Object.entries(obj.commands)) {
        this.dict.set(id, parseFormat(id, fmt));
      }
    }
    if (obj.responses) {
      for (const [fmt, id] of Object.entries(obj.responses)) {
        this.dict.set(id, parseFormat(id, fmt));
      }
    }
    this.dictionarySource = source;
  }

  /** Decompress captured identify chunks using DecompressionStream('deflate'). */
  async tryDecompressIdentify(): Promise<boolean> {
    if (this.identifyChunks.length === 0) return false;
    const total = this.identifyChunks.reduce((a, c) => a + c.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of this.identifyChunks) {
      merged.set(c, off);
      off += c.length;
    }
    try {
      const ds = new DecompressionStream('deflate');
      const text = await new Response(new Blob([merged]).stream().pipeThrough(ds)).text();
      const json = JSON.parse(text) as { commands?: Record<string, number>; responses?: Record<string, number> };
      this.loadDictionary(json, 'stream');
      return true;
    } catch {
      return false;
    }
  }

  push(port: number, dir: 0 | 1, byte: number): DecodedKlipperFrame | null {
    const key = port * 2 + dir;
    const buf = this.bufs.get(key) ?? [];
    this.bufs.set(key, buf);
    // A sync byte alone separates frames.
    if (buf.length === 0 && byte === KLIPPER_SYNC) return null;
    buf.push(byte & 0xff);
    // The length comes first, and the value of the sync byte may occur inside.
    const need = buf[0]!;
    const framed = need >= KLIPPER_MIN_LEN && need <= KLIPPER_MAX_LEN && (buf.length < 2 || (buf[1]! & ~KLIPPER_SEQ_MASK) === KLIPPER_DEST);
    if (byte === LINE_FEED && buf.length > 2 && buf.every((b) => (b >= 0x20 && b < 0x7f) || b === 0x0d || b === LINE_FEED)) {
      const raw = new Uint8Array(buf);
      buf.length = 0;
      return { port, dir, seq: 0, len: raw.length, crc: 0, crcOk: true, msgId: null, name: '', params: {}, raw, text: String.fromCharCode(...raw).trim() };
    }
    if (byte !== KLIPPER_SYNC || (framed && buf.length < need)) return null;
    const frameBytes = new Uint8Array(buf);
    buf.length = 0;
    if (frameBytes.length < KLIPPER_MIN_LEN || frameBytes.length > KLIPPER_MAX_LEN) {
      return {
        port, dir, seq: 0, len: frameBytes.length, crc: 0, crcOk: false,
        msgId: null, name: 'sync/short', params: {}, raw: frameBytes,
      };
    }
    const len = frameBytes[0]!;
    const seq = frameBytes[1]! & KLIPPER_SEQ_MASK;
    const body = frameBytes.subarray(0, frameBytes.length - 3);
    const crcHi = frameBytes[frameBytes.length - 3]!;
    const crcLo = frameBytes[frameBytes.length - 2]!;
    const rxCrc = (crcHi << 8) | crcLo;
    const calcCrc = crc16Ccitt(body);
    const crcOk = rxCrc === calcCrc && len === frameBytes.length;

    const payload = frameBytes.subarray(2, frameBytes.length - 3);
    if (payload.length === 0) {
      return { port, dir, seq, len, crc: rxCrc, crcOk, msgId: null, name: 'ack', params: {}, raw: frameBytes };
    }

    const [msgId, pOff] = decodeVarint(payload, 0);
    const def = this.dict.get(msgId);
    const params: Record<string, number | string> = {};
    let off = pOff;
    if (def) {
      for (const p of def.params) {
        if (off >= payload.length) break;
        if (p.type === '%*s' || p.type === '%.*s') {
          const [slen, nextOff] = decodeVarint(payload, off);
          const slice = payload.subarray(nextOff, Math.min(payload.length, nextOff + slen));
          off = nextOff + slen;
          if (msgId === 0 && p.name === 'data' && slice.length > 0) {
            this.identifyChunks.push(slice.slice());
          }
          params[p.name] = Array.from(slice).map((b) => b.toString(16).padStart(2, '0')).join(' ');
        } else {
          const [val, nextOff] = decodeVarint(payload, off);
          off = nextOff;
          // The type says whether the number has a sign, as in klippy/msgproto.py.
          params[p.name] = p.type === '%i' || p.type === '%hi' ? val : val >>> 0;
        }
      }
    }

    return {
      port,
      dir,
      seq,
      len,
      crc: rxCrc,
      crcOk,
      msgId,
      name: def ? def.name : `unknown_${msgId}`,
      params,
      raw: frameBytes,
    };
  }
}

/** Build a valid Klipper frame for tests and synthetic vectors. */
export function buildKlipperFrame(seq: number, payload: Uint8Array): Uint8Array {
  const len = payload.length + 5;
  const out = new Uint8Array(len);
  out[0] = len;
  out[1] = 0x10 | (seq & KLIPPER_SEQ_MASK);
  out.set(payload, 2);
  const crc = crc16Ccitt(out.subarray(0, len - 3));
  out[len - 3] = (crc >> 8) & 0xff;
  out[len - 2] = crc & 0xff;
  out[len - 1] = KLIPPER_SYNC;
  return out;
}
