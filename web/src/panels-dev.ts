// Standalone dev entry that mounts all instrument panels against SyntheticBackend.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  consolePanel,
  faultsPanel,
  memoryMapPanel,
  mmioTracePanel,
  motionPanel,
  thermalPanel,
  uartKlipperPanel,
  vitalsPanel,
} from './panels/index';
import { SyntheticBackend } from './twin/synthetic';

const root = document.getElementById('panels-root');
if (!root) throw new Error('Missing #panels-root');

const twin = new SyntheticBackend({ seed: 42, speed: 3 });

const panels = [
  { panel: vitalsPanel, wide: true },
  { panel: memoryMapPanel, wide: true },
  { panel: thermalPanel, wide: false },
  { panel: motionPanel, wide: false },
  { panel: mmioTracePanel, wide: false },
  { panel: uartKlipperPanel, wide: false },
  { panel: consolePanel, wide: true },
  { panel: faultsPanel, wide: true },
];

for (const { panel, wide } of panels) {
  const slot = document.createElement('div');
  if (wide) slot.className = 'wide';
  root.appendChild(slot);
  panel.mount(slot, twin);
}

twin.start();
