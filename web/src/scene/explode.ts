// Where each part goes when the printer is taken apart, and what it is called.
// Offsets are millimetres in Blender axes: X right, Y to the rear, Z up.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface Apart {
  by: readonly [number, number, number];
  /** Turn about the vertical, degrees, to show the working side. */
  yaw?: number;
  label?: string;
  /** Where the line of the label should end, 0 to 1 in the bounding box of the part; default centre. model/pins.ts finds the nearest visible point. */
  at?: readonly [number, number, number];
  /** Named on a narrow view as well. */
  key?: true;
  /** 0 for the enclosure, which moves first, 1 for the parts inside. */
  stage: 0 | 1;
}

/** The whole machine rises so that the base can drop away below it, mm. */
export const LIFT = 130;

export const APART: Readonly<Record<string, Apart>> = {
  lid: { by: [0, 0, 440], label: 'Lid', at: [0.92, 0.1, 1], key: true, stage: 0 },
  cover_top: { by: [0, 0, 330], label: 'Top cover', at: [0.97, 0.05, 0.5], key: true, stage: 0 },
  panel_left: { by: [-300, 0, 0], label: 'Left panel', stage: 0 },
  panel_right: { by: [330, 0, 0], label: 'Right panel', at: [0.6, 0.75, 0.93], stage: 0 },
  panel_rear: { by: [0, 520, 0], label: 'Rear panel', at: [0.1, 0, 0.7], stage: 0 },
  panel_front: { by: [60, -330, 0], label: 'Front with display', at: [0.97, 0.03, 0.7], stage: 0 },
  door: { by: [90, -520, 0], label: 'Glass door', at: [0.3, 0.3, 0.12], key: true, stage: 0 },
  base_skirt: { by: [0, 0, -LIFT], label: 'Base', at: [0.03, 0.15, 0.8], key: true, stage: 0 },
  spool_holder: { by: [-130, 420, 420], label: 'Filament spool', at: [0.2, 0.9, 0.6], stage: 0 },
  filament_sensor: { by: [250, 60, 330], label: 'Filament sensor', at: [1, 0.5, 0.5], stage: 0 },
  frame: { by: [0, 0, 0], label: 'Steel frame', at: [0.93, 0.1, 0.94], stage: 0 },

  liner_group: { by: [0, 300, 0], label: 'Chamber liner', at: [0, 0.4, 0.75], stage: 1 },
  chamber_fan: { by: [-40, 300, 0], label: 'Chamber fan', at: [1, 0.1, 0.5], stage: 1 },
  external_fan: { by: [0, 380, 0], stage: 1 },
  internal_fan: { by: [0, 380, 0], stage: 1 },
  gantry_fixed: { by: [0, 0, 170], label: 'Belts and XY motors', at: [0.97, 0.1, 0.6], stage: 1 },
  gantry: { by: [0, 0, 170], label: 'X axis', at: [0.85, 0, 0.9], stage: 1 },
  zdrive: { by: [0, 0, 0], label: 'Z screws', at: [0.975, 0.03, 0.93], key: true, stage: 1 },
  build_plate: { by: [0, 0, 74], label: 'Build plate', at: [0.96, 0.05, 1], key: true, stage: 1 },
  heat_plate: { by: [0, 0, 34], label: 'Bed heater', at: [0.96, 0.03, 1], stage: 1 },
  servo: { by: [0, 60, 0], stage: 1 },

  mainboard: { by: [560, -520, 210], yaw: 180, label: 'Mainboard', key: true, stage: 1 },
  psu: { by: [740, -360, -110], yaw: 180, label: 'Power supply', at: [0.9, 0.5, 0.6], key: true, stage: 1 },

  toolhead: { by: [-760, -40, 30], stage: 1 },
  th_front: { by: [0, -190, 0], label: 'Head cover', at: [0.5, 1, 0.9], stage: 1 },
  part_fan: { by: [0, -105, 0], label: 'Part fan', at: [0.5, 1, 0.1], stage: 1 },
  th_back: { by: [0, 0, 110], label: 'Head shell', stage: 1 },
  cable_bracket: { by: [0, 0, 165], label: 'Cable bracket', stage: 1 },
  th_carriage: { by: [0, 100, 0], label: 'Carriage', stage: 1 },
  e_motor: { by: [0, 190, 0], label: 'Extruder motor', stage: 1 },
  extruder: { by: [80, -10, 40], label: 'Extruder gears', stage: 1 },
  hotend: { by: [0, 0, -95], label: 'Hot end', key: true, stage: 1 },
  hb_fan: { by: [-90, 0, -20], label: 'Heat sink fan', stage: 1 },
  eboard: { by: [0, 0, 250], label: 'Toolhead board', key: true, stage: 1 },
};

const smooth = (v: number): number => {
  const t = Math.min(1, Math.max(0, v));
  return t * t * (3 - 2 * t);
};

/** Travel of a part for the slider position k: enclosure first, inside after. */
export function travel(stage: 0 | 1, k: number): number {
  return stage === 0 ? smooth(k / 0.6) : smooth((k - 0.35) / 0.65);
}

/** Where a part stands with the printer apart by `k`: its rest or present place, plus its way out. Both in three.js axes. */
export function apartBy(name: string, k: number): readonly [number, number, number] {
  const a = APART[name];
  const t = a ? travel(a.stage, k) : 0;
  const [x, y, z] = a?.by ?? [0, 0, 0];
  return [x * t, z * t, -y * t];
}
