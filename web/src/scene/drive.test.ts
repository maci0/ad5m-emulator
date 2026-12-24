import { expect, test } from 'bun:test';
import { DIMS, STEPS_PER_REV } from './dims';
import { GEAR, turns, Z_PULLEY } from './drive';
import { FRAG_ROUGH } from './materials';
import { loadPacked } from './model/packed';
import { coreXyPath, zBeltPath } from './motion';

/** Motor steps for a head position, Klipper's CoreXY: A = x + y, B = x - y. */
const PER_MM = STEPS_PER_REV / 40;
const steps = (x: number, y: number, z = 0) => [(x + y) * PER_MM, (x - y) * PER_MM, (z * STEPS_PER_REV) / DIMS.zLead, 0];

type Path = ReturnType<typeof coreXyPath>;

/** Speed of the belt along the direction of growing angle at a wheel, per mm of travel. Teeth are counted from the clamp. */
function beltAt(now: Path, next: Path, cx: number, cy: number, r: number): number {
  const near = now.map((_, i) => i).filter((i) => Math.abs(Math.hypot(now[i]!.x - cx, now[i]!.y - cy) - r) < 0.02);
  expect(near.length).toBeGreaterThan(5);
  const i = near[Math.floor(near.length / 2)]!;
  const [a, b] = [now[i]!, now[i + 1]!];
  const sense = Math.sign((a.x - cx) * (b.y - a.y) - (a.y - cy) * (b.x - a.x));
  // A higher count at the same place: the belt has moved back along its path.
  return -sense * (next[i]!.s - now[i]!.s);
}

test('belts and all their wheels move alike', async () => {
  const { part } = await loadPacked();
  const { r } = DIMS.belt;
  for (const [dx, dy] of [[1, 0], [0, 1], [0.6, -0.8]] as const) {
    const before = turns(steps(20, -10), 20, -10, 0).y;
    const after = turns(steps(20 + dx, -10 + dy), 20 + dx, -10 + dy, 0).y;
    for (const [name, mirrored, onGantry] of [
      ['pulley_a', false, false], ['idler_fa', false, false], ['idler_ra', false, false],
      ['pulley_b', true, false], ['idler_fb', true, false], ['idler_rb', true, false],
      ['idler_xla', false, true], ['idler_xra', false, true], ['idler_xlb', true, true], ['idler_xrb', true, true],
    ] as const) {
      const o = part(name).position;
      // Wheels on the gantry ride along in Y; the path is taken at the same place of the gantry.
      const at = onGantry ? [o.x, -o.z + DIMS.klipperY0 + DIMS.xRod.dy - 10] as const : [o.x, -o.z] as const;
      const now = coreXyPath(20, -10, mirrored);
      const next = coreXyPath(20 + dx, onGantry ? -10 : -10 + dy, mirrored);
      expect((after[name]! - before[name]!) * r).toBeCloseTo(beltAt(now, next, at[0], at[1], r), 3);
    }
  }
});

test('the Z belt moves with its pulleys', () => {
  const path = zBeltPath();
  const t = turns([0, 0, STEPS_PER_REV / 4, 0], 0, 0, 0);
  for (const [name, [cx, cy]] of [['zmotor_pulley', DIMS.zMotor], ['zscrew_0', DIMS.zScrews[0]!], ['zscrew_1', DIMS.zScrews[1]!]] as const) {
    const i = path.findIndex((p) => Math.abs(Math.hypot(p.x - cx!, p.y - cy!) - Z_PULLEY) < 0.02);
    // From one end of the turn, a few points on.
    const [a, b] = [path[i]!, path[i + 4]!];
    const sense = Math.sign((a.x - cx!) * (b.y - a.y) - (a.y - cy!) * (b.x - a.x));
    expect(t.y[name]! * Z_PULLEY).toBeCloseTo(sense * t.zBelt, 6);
  }
});

test('the thread of the Z screws takes the bed the way it goes', () => {
  // As the shader draws it: height at which a crest stands for an angle x to z.
  const sign = /fract\( q ([+-]) 4\.0 \* atan\( vON\.z, vON\.x \)/.exec(FRAG_ROUGH)?.[1];
  const crest = (angle: number) => ((sign === '-' ? 1 : -1) * 4 * angle * 2) / (2 * Math.PI);
  const [z, up] = [3, turns(steps(0, 0, 3), 0, 0, 0).y['zscrew_0']!];
  // Turned to the left by `up`, the crest at a fixed place is the one that stood at the angle x to z larger by it.
  expect(crest(up) - crest(0)).toBeCloseTo(-z, 6);
});

test('the gears push the filament down, and the motor turns against the driven gear', async () => {
  const { part } = await loadPacked();
  const [a, b] = [turns([0, 0, 0, 0], 0, 0, 0).z, turns([0, 0, 0, 100], 0, 0, 1).z];
  for (const name of ['e_gear_drive', 'e_gear_idle']) {
    // Height speed of the rim on the side of the filament, which runs at x = 0.
    const rim = (b[name]! - a[name]!) * -Math.sign(part(name).position.x) * GEAR;
    expect(rim).toBeCloseTo(-1, 6);
  }
  expect(Math.sign(b['e_shaft']!)).toBe(-Math.sign(b['e_gear_drive']!));
});
