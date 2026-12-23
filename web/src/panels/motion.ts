// Motion panel: step rate per motor, CoreXY A/B vs X/Y position, current,
// and stall markers.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend } from '../twin/backend';
import { facts, make, section } from './dom';
import type { Panel } from './panel';
import { fmtFixed, isHostVisible } from './visibility';

const MOTORS = ['A', 'B', 'Z', 'E'];

/** Full scale: one CoreXY motor on a 600 mm/s diagonal, 80 steps/mm. */
const FULL_SCALE_HZ = 600 * Math.SQRT2 * 80;

export const motionPanel: Panel = {
  id: 'motion',
  title: 'Motion',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = section('Motion step rates and CoreXY position', 'Motion (CoreXY)');
    const { root: where, values } = facts(['X'], ['Y'], ['Z'], ['Filament']);
    const table = make('div', 'inst-motors');
    const rows = MOTORS.map((name) => {
      const fill = make('i');
      const track = make('div', '', fill);
      const [hz, amps] = [make('span'), make('span')];
      const stall = make('span', 'inst-stall');
      track.append(stall);
      table.append(make('b', '', name), track, hz, amps);
      return { fill, track, hz, amps, stall };
    });
    root.append(where, table);
    host.append(root);

    const update = () => {
      if (!isHostVisible(host)) return;
      const snap = twin.snapshot();
      if (!snap) return;
      [fmtFixed(snap.pos[0], 1), fmtFixed(snap.pos[1], 1), fmtFixed(snap.pos[2], 2), fmtFixed(snap.filamentMm, 1)].forEach((v, i) => {
        values[i]!.textContent = `${v} mm`;
      });
      rows.forEach((r, i) => {
        // The sign is the direction.
        const hz = snap.motorStepHz[i] ?? 0;
        const stalled = (snap.motorStalled & (1 << i)) !== 0;
        r.fill.style.width = `${Math.min(100, (Math.abs(hz) / FULL_SCALE_HZ) * 100).toFixed(1)}%`;
        r.track.toggleAttribute('data-stalled', stalled);
        r.hz.textContent = `${fmtFixed(hz, 0)} Hz`;
        r.amps.textContent = `${(snap.motorCurrentA[i] ?? 0).toFixed(2)} A`;
        r.stall.textContent = stalled ? 'stalled' : '';
      });
    };
    update();
    const timer = setInterval(update, 100);

    return () => {
      clearInterval(timer);
      root.remove();
    };
  },
};
