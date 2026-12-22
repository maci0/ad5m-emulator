// Exports all self-contained instrument panels for W8 to place.
// SPDX-License-Identifier: GPL-2.0-or-later

export type { Panel } from './panel';
export { memoryMapPanel } from './memory-map';
export { mmioTracePanel } from './mmio-trace';
export { uartKlipperPanel } from './uart-klipper';
export { consolePanel } from './console';
export { thermalPanel } from './thermal';
export { motionPanel } from './motion';
export { vitalsPanel } from './vitals';
export { faultsPanel } from './faults';
