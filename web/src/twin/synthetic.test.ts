import { describe, expect, test } from 'bun:test';
import { Ad5mFault } from './layout.gen';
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
});
