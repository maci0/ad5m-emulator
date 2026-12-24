import { describe, expect, test } from 'bun:test';
import { Ad5mDepFlag, Ad5mFault } from './layout.gen';
import { SyntheticBackend, SYNTHETIC_MMIO_REGIONS } from './synthetic';

describe('SyntheticBackend', () => {
  test('is deterministic with the same seed', () => {
    const a = new SyntheticBackend({ seed: 1234, speed: 2 });
    const b = new SyntheticBackend({ seed: 1234, speed: 2 });
    for (let i = 0; i < 40; i++) {
      a.stepTick(0.02);
      b.stepTick(0.02);
    }
    expect(a.snapshot()).toEqual(b.snapshot());
    expect(a.mmioCounts()).toEqual(b.mmioCounts());
  });

  test('heats up and reacts to faults', () => {
    const sim = new SyntheticBackend({ seed: 7, speed: 5 });
    for (let i = 0; i < 100; i++) sim.stepTick(0.05);
    const heated = sim.snapshot()!;
    expect(heated.temp.hotend).toBeGreaterThan(60);
    expect(heated.temp.bed).toBeGreaterThan(30);

    sim.send({ op: 'fault', bit: Ad5mFault.AD5M_FAULT_HEATER_HOTEND_DEAD, on: true });
    for (let i = 0; i < 50; i++) sim.stepTick(0.05);
    const cooled = sim.snapshot()!;
    expect(cooled.duty.hotend).toBe(0);
    expect(cooled.temp.hotend).toBeLessThan(heated.temp.hotend);
  });

  test('a broken or shorted sensor switches its heater off, as the note at the picture says', () => {
    const { AD5M_FAULT_THERM_HOTEND_OPEN: open, AD5M_FAULT_THERM_HOTEND_SHORT: short, AD5M_FAULT_THERM_BED_OPEN: bed } = Ad5mFault;
    for (const [bit, part] of [[open, 'hotend'], [short, 'hotend'], [bed, 'bed']] as const) {
      const sim = new SyntheticBackend({ seed: 7 });
      for (let t = 0; t < 60; t += 0.05) sim.stepTick(0.05);
      const before = sim.snapshot()!;
      sim.send({ op: 'fault', bit, on: true });
      for (let t = 0; t < 5; t += 0.05) sim.stepTick(0.05);
      expect(sim.snapshot()!.duty[part]).toBe(0);
      expect(sim.snapshot()!.temp[part]).toBeLessThan(before.temp[part]);
    }
  });

  test('a loose thermistor keeps its heater at full power until the shutdown', () => {
    const sim = new SyntheticBackend({ seed: 7 });
    const run = (s: number) => {
      for (let t = 0; t < s; t += 0.05) sim.stepTick(0.05);
      return sim.snapshot()!;
    };
    const normal = run(120);
    sim.send({ op: 'fault', bit: Ad5mFault.AD5M_FAULT_THERM_HOTEND_LOOSE, on: true });
    sim.send({ op: 'fault', bit: Ad5mFault.AD5M_FAULT_THERM_BED_LOOSE, on: true });
    const hot = run(190);
    expect(hot.duty).toEqual({ hotend: 1, bed: 1 });
    expect(hot.temp.hotend).toBeGreaterThan(normal.temp.hotend + 20);
    expect(hot.temp.bed).toBeGreaterThan(normal.temp.bed + 20);
    const off = run(20);
    expect(off.duty).toEqual({ hotend: 0, bed: 0 });
    expect(off.temp.hotend).toBeLessThan(hot.temp.hotend);
  });

  test('exposes MMIO regions, framebuffer and deposition batches', () => {
    const sim = new SyntheticBackend({ seed: 1 });
    expect(sim.mmioRegions().length).toBe(SYNTHETIC_MMIO_REGIONS.length);
    const fb = sim.framebuffer();
    expect(fb).not.toBeNull();
    expect(fb!.length).toBe(800 * 480 * 4);

    let gotDep = 0;
    sim.onDeposition((b) => { gotDep += b.count; });
    for (let i = 0; i < 30; i++) sim.stepTick(0.05);
    expect(gotDep).toBeGreaterThan(0);
  });

  /** Runs `gcode` in ticks of `dt` and returns the records of its first pass. */
  function records(gcode: string, dt: number, seconds: number) {
    const sim = new SyntheticBackend({ gcode });
    const out: { x: number; y: number; e: number; dt: number; flags: number }[] = [];
    sim.onDeposition((b) => {
      for (let i = 0; i < b.count; i++) {
        const [x, y, , e, t] = b.f32.subarray(i * 6, i * 6 + 6);
        out.push({ x: x!, y: y!, e: e!, dt: t!, flags: b.meta[i]! & 0xffff });
      }
    });
    for (let t = 0; t < seconds; t += dt) sim.stepTick(dt);
    return { sim, out };
  }

  // The 100 mm travel at 100 mm/s takes about 1.01 s, the first extrusion too.
  const TRAVEL_THEN_DRAW = 'G1 X100 Y0 F6000\nG1 X100 Y100 E5 F6000\nG1 X0 Y100 F6000';

  test.each([1 / 60, 0.15])('a travel ends with a record at its end point (tick %p s)', (dt) => {
    const { sim, out } = records(TRAVEL_THEN_DRAW, dt, 1.5);
    const first = out.findIndex((r) => r.flags & Ad5mDepFlag.AD5M_DEP_EXTRUDE);
    expect(first).toBeGreaterThan(0);
    expect(out[first - 1]).toMatchObject({ x: 100, y: 0, e: 0 });
    // Records account for all of the time, so consumers can count back from now.
    expect(out.reduce((a, r) => a + r.dt, 0)).toBeCloseTo(Number(sim.snapshot()!.vtimeNs) / 1e9, 4);
  });

  test.each([1 / 60, 0.15])('filament follows distance, also while accelerating (tick %p s)', (dt) => {
    const { out } = records(TRAVEL_THEN_DRAW, dt, 2.5);
    let last = { x: 0, y: 0 };
    let total = 0;
    for (const r of out) {
      if (r.flags & Ad5mDepFlag.AD5M_DEP_EXTRUDE) {
        expect(r.e).toBeCloseTo(0.05 * Math.hypot(r.x - last.x, r.y - last.y), 5);
        total += r.e;
      }
      last = r;
    }
    expect(total).toBeCloseTo(5, 5);
  });

  test('only a jump of the nozzle is a discontinuity', () => {
    const { out } = records(TRAVEL_THEN_DRAW, 1 / 60, 3.5);
    const jumps = out.flatMap((r, i) => (r.flags & Ad5mDepFlag.AD5M_DEP_DISCONTINUITY ? [i] : []));
    // The first record, and the start over after the last move.
    expect(jumps).toHaveLength(2);
    expect(jumps[0]).toBe(0);
    expect(out[jumps[1]! - 1]).toMatchObject({ x: 0, y: 100 });
  });
});
