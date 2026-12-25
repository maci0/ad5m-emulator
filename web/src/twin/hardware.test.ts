import { describe, expect, test } from 'bun:test';
import type { TwinHardware } from './backend';
import { cpuText, emmcCalculated, emmcText, OLD_STATE_SIZE, readHardware, socText } from './hardware';
import { AD5M_TWIN_STATE_SIZE, Ad5mEmmcMode, Ad5mFeature, Ad5mTwinStateLayout as L } from './layout.gen';
import { parseSnapshot } from './native-backend';
import { decodeTraceChunk } from './replay-codec';
import { encodeRecord, TRACE_TAG, traceRecords } from './trace-records';

const tuned: TwinHardware = { cpuKhz: 1_392_000, emmcKhz: 100_000, emmcMode: Ad5mEmmcMode.AD5M_EMMC_HS200, socC: 61.5 };

/** Ad5mTwinState as an emulator of today or, with OLD_STATE_SIZE, as one of the releases 1 to 4 has it. */
function state(size: number): Uint8Array {
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  v.setUint32(L.boot_stage, 7, true);
  v.setUint32(L.features, Ad5mFeature.AD5M_FEATURE_RESTART | (size === OLD_STATE_SIZE ? 0 : Ad5mFeature.AD5M_FEATURE_HARDWARE), true);
  if (size > OLD_STATE_SIZE) {
    v.setUint32(L.cpu_khz, tuned.cpuKhz, true);
    v.setUint32(L.emmc_khz, tuned.emmcKhz, true);
    v.setUint32(L.emmc_mode, tuned.emmcMode, true);
    v.setFloat32(L.temp_soc, tuned.socC, true);
  }
  return out;
}

/** The payload of a SNAPSHOT frame: the state, then the time ratio. */
function payload(size: number): Uint8Array {
  const out = new Uint8Array(size + 4);
  out.set(state(size));
  new DataView(out.buffer).setFloat32(size, 0.5, true);
  return out;
}

describe('clocks and temperature of the processor board', () => {
  test('the old state ends after features and keeps its 256 bytes', () => {
    expect(OLD_STATE_SIZE).toBe(256);
    expect(L.features + 4).toBe(OLD_STATE_SIZE);
  });

  test('from a bridge of today and an older one', () => {
    const now = parseSnapshot(payload(AD5M_TWIN_STATE_SIZE));
    expect(now?.hardware).toEqual(tuned);
    expect(now?.timeRatio).toBe(0.5);
    const old = parseSnapshot(payload(OLD_STATE_SIZE));
    expect(old?.bootStage).toBe(7);
    expect(old?.hardware).toBeNull();
    expect(old?.timeRatio).toBe(0.5);
    expect(parseSnapshot(new Uint8Array(OLD_STATE_SIZE))).toBeNull();
  });

  test('from the memory of an older emulator, where other data follows the state', () => {
    const memory = new Uint8Array(OLD_STATE_SIZE + 64).fill(0xff);
    memory.set(state(OLD_STATE_SIZE));
    expect(readHardware(new DataView(memory.buffer), 0, memory.length)).toBeNull();
    const now = state(AD5M_TWIN_STATE_SIZE);
    expect(readHardware(new DataView(now.buffer), 0, now.length)).toEqual(tuned);
    // The bit without the bytes, as in a record that was cut.
    expect(readHardware(new DataView(now.buffer), 0, AD5M_TWIN_STATE_SIZE - 4)).toBeNull();
  });

  test('from a recording of today and an older one', () => {
    const chunk = (size: number) => encodeRecord(TRACE_TAG.SNAPSHOT, state(size));
    const read = (size: number) => {
      const c = chunk(size);
      return decodeTraceChunk(c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) as ArrayBuffer).snapshots[0];
    };
    expect(read(AD5M_TWIN_STATE_SIZE)?.hardware).toEqual(tuned);
    expect(read(OLD_STATE_SIZE)?.hardware).toBeNull();
    expect(read(OLD_STATE_SIZE)?.bootStage).toBe(7);
    expect(() => traceRecords(encodeRecord(TRACE_TAG.SNAPSHOT, new Uint8Array(264)))).toThrow('malformed');
  });

  test('is never shown as 0 when it is not known', () => {
    expect([cpuText(null), socText(null), emmcText(null)]).toEqual(['not known', 'not known', 'not known']);
    expect(emmcCalculated(null)).toBe(false);
  });

  test('in words', () => {
    expect([cpuText(tuned), socText(tuned), emmcText(tuned)]).toEqual(['1392 MHz', '61.5 °C', '100 MHz, HS200']);
    expect(emmcCalculated(tuned)).toBe(true);
    const stock = { cpuKhz: 1_008_000, emmcKhz: 25_000, emmcMode: Ad5mEmmcMode.AD5M_EMMC_HS52, socC: 45 };
    expect([cpuText(stock), emmcText(stock)]).toEqual(['1008 MHz', '25 MHz, high speed']);
    expect(emmcCalculated(stock)).toBe(false);
    expect(emmcText({ ...stock, emmcKhz: 0 })).toBe('clock off');
    expect(emmcText({ ...stock, emmcKhz: 400, emmcMode: Ad5mEmmcMode.AD5M_EMMC_LEGACY })).toBe('0.4 MHz, basic timing');
  });
});
