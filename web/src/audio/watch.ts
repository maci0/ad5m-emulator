// What the sound engine is told about the machine, read from its snapshots, and
// from where each part is heard.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Vector3 } from 'three';
import type { TwinSnapshot } from '../twin/backend';
import { Ad5mInput } from '../twin/layout.gen';
import type { Frame, Happening } from './engine';
import { FAN_NAMES } from './voices';

/** Metres at which a part is heard at its full level. */
const NEAR = 0.5;

/** What the machine did between two snapshots, for the engine. */
export class Watch {
  private buzzer = 0;
  private servo: number | null = null;
  private touching: boolean | null = null;

  look(s: TwinSnapshot): Happening[] {
    const at = Number(s.vtimeNs) / 1e9;
    const out: Happening[] = [];
    const hz = s.buzzerHz > 20 ? s.buzzerHz : 0;
    if (hz !== this.buzzer) out.push({ at, kind: 'buzzer', hz });
    this.buzzer = hz;
    if (this.servo !== null && Math.abs(s.servoDeg - this.servo) > 2) out.push({ at, kind: 'servo', degrees: s.servoDeg - this.servo });
    if (this.servo === null || Math.abs(s.servoDeg - this.servo) > 2) this.servo = s.servoDeg;
    const touching = s.weightG > (this.touching ? 10 : 25);
    if (this.touching === false && touching) out.push({ at, kind: 'touch', grams: s.weightG });
    this.touching = touching;
    return out;
  }
}

/** The machine's state as the engine wants it; the motion and the places come from elsewhere. */
export function state(s: TwinSnapshot): Pick<Frame, 'amps' | 'slip' | 'duty' | 'closed'> {
  const door = (s.inputs & Ad5mInput.AD5M_IN_DOOR_CLOSED) !== 0;
  const lid = (s.inputs & Ad5mInput.AD5M_IN_LID_CLOSED) !== 0;
  const power = (s.inputs & Ad5mInput.AD5M_IN_SWITCHED_OFF) === 0;
  return {
    amps: s.motorCurrentA.map((a, k) => (s.motorEnabled & (1 << k) ? a : 0)),
    slip: s.motorStepHz.map((hz, k) => (s.motorStalled & (1 << k) ? hz / 16 : 0)),
    duty: FAN_NAMES.map((n) => (n === 'supply' ? Number(power) : s.fan[n])),
    closed: (Number(door) + Number(lid)) / 2,
  };
}

/** Left and right level of a sound at `p` (m) for a listener at `ear` whose right is `right`. */
export function heard(p: Vector3, ear: Vector3, right: Vector3): [left: number, right: number] {
  const d = Math.max(0.05, p.distanceTo(ear));
  const side = ((p.x - ear.x) * right.x + (p.y - ear.y) * right.y + (p.z - ear.z) * right.z) / d;
  const level = NEAR / (NEAR + 0.8 * (Math.max(d, NEAR) - NEAR));
  const turn = ((1 + 0.85 * side) * Math.PI) / 4;
  return [level * Math.SQRT2 * Math.cos(turn), level * Math.SQRT2 * Math.sin(turn)];
}
