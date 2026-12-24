// Settings of OrcaSlicer 2.5.4 for the example prints, chosen for this
// project: the limits of the printer are those of its printer.base.cfg. What
// is not set here is the slicer's own default. The code at the start and at
// the end of a print is ours too.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Degrees Celsius, and grams in a cubic centimetre. */
const PLA = { nozzle: 210, bed: 55, density: 1.24 } as const;
/** Half of the bed in X and Y, and the height, mm. */
export const BED = 110;
export const HEIGHT = 220;
export const AREA = [`-${BED}x-${BED}`, `${BED}x-${BED}`, `${BED}x${BED}`, `-${BED}x${BED}`] as const;
/** Two lines in front of the part fill the nozzle. The slicer pulls the filament back after them. */
export const PRIME_Y = -107;

/**
 * The official firmware has homed the printer before it sends the first line. Its Klipper answers
 * START_PRINT and END_PRINT with "Unknown command" and goes on. Forge-X homes and heats in them.
 */
const START = `START_PRINT EXTRUDER_TEMP=${PLA.nozzle} BED_TEMP=${PLA.bed}
M140 S${PLA.bed}
M104 S${PLA.nozzle}
M190 S${PLA.bed}
M109 S${PLA.nozzle}
G90
M83
G1 Z5 F1200
G1 X-60 Y${PRIME_Y} F12000
G1 Z0.3 F600
G1 X60 E10 F1800
G1 Y${PRIME_Y + 0.6} F1800
G1 X-60 E10 F1800
G1 Z1 F600
G92 E0`;

/** The bed goes down, the head to the rear. */
const END = `G1 E-2 F2100
G91
G1 Z10 F1200
G90
G1 X100 Y100 F12000
M104 S0
M140 S0
M107
END_PRINT`;

const NAME = 'Adventurer 5M Pro, 0.4 mm';

export const MACHINE = {
  type: 'machine', name: NAME, from: 'User', instantiation: 'true', version: '2.5.4.0',
  printer_technology: 'FFF', printer_model: 'Flashforge Adventurer 5M Pro', printer_settings_id: NAME, printer_variant: '0.4',
  gcode_flavor: 'klipper', nozzle_diameter: ['0.4'], single_extruder_multi_material: '0',
  printable_area: AREA, printable_height: `${HEIGHT}`,
  use_relative_e_distances: '1', disable_m73: '1', auxiliary_fan: '0', thumbnails: '',
  machine_max_speed_x: ['600', '600'], machine_max_speed_y: ['600', '600'], machine_max_speed_z: ['20', '20'], machine_max_speed_e: ['30', '30'],
  machine_max_acceleration_x: ['20000', '20000'], machine_max_acceleration_y: ['20000', '20000'], machine_max_acceleration_z: ['500', '500'], machine_max_acceleration_e: ['5000', '5000'],
  machine_max_acceleration_extruding: ['20000', '20000'], machine_max_acceleration_retracting: ['5000', '5000'], machine_max_acceleration_travel: ['20000', '20000'],
  machine_max_jerk_x: ['9', '9'], machine_max_jerk_y: ['9', '9'], machine_max_jerk_z: ['3', '3'], machine_max_jerk_e: ['2.5', '2.5'],
  retraction_length: ['0.8'], retraction_speed: ['35'], deretraction_speed: ['35'], retraction_minimum_travel: ['1.5'], z_hop: ['0'], wipe: ['0'],
  machine_start_gcode: START, machine_end_gcode: END, layer_change_gcode: '', before_layer_change_gcode: '', change_filament_gcode: '',
} as const;

export const PROCESS: Readonly<Record<string, string | readonly string[]>> = {
  type: 'process', name: 'Example', from: 'User', instantiation: 'true', version: '2.5.4.0', print_settings_id: 'Example',
  compatible_printers: [NAME],
  // Else the slicer sets the bed to 35 °C after the first layer.
  curr_bed_type: 'High Temp Plate',
  layer_height: '0.2', initial_layer_print_height: '0.2',
  line_width: '0.42', initial_layer_line_width: '0.5', outer_wall_line_width: '0.42', inner_wall_line_width: '0.45', top_surface_line_width: '0.42',
  internal_solid_infill_line_width: '0.45', sparse_infill_line_width: '0.45', support_line_width: '0.42',
  wall_loops: '2', wall_generator: 'classic', top_shell_layers: '4', bottom_shell_layers: '3', sparse_infill_density: '12%', sparse_infill_pattern: 'grid',
  top_surface_pattern: 'monotonicline', bottom_surface_pattern: 'monotonic', seam_position: 'aligned',
  outer_wall_speed: '160', inner_wall_speed: '240', sparse_infill_speed: '250', internal_solid_infill_speed: '220', top_surface_speed: '150', gap_infill_speed: '150',
  initial_layer_speed: '50', initial_layer_infill_speed: '80', bridge_speed: '30', internal_bridge_speed: '120', travel_speed: '400', small_perimeter_speed: '50%',
  default_acceleration: '8000', outer_wall_acceleration: '5000', initial_layer_acceleration: '1000', travel_acceleration: '8000', top_surface_acceleration: '3000',
  skirt_loops: '0', brim_type: 'no_brim', enable_support: '0', enable_prime_tower: '0', enable_arc_fitting: '0', spiral_mode: '0',
  resolution: '0.02', gcode_comments: '0', gcode_label_objects: '0', exclude_object: '0', reduce_infill_retraction: '1', detect_overhang_wall: '1',
  elefant_foot_compensation: '0.1', only_one_wall_top: '1', wall_infill_order: 'inner wall/outer wall/infill',
};

export const FILAMENT = {
  type: 'filament', name: 'PLA', from: 'User', instantiation: 'true', version: '2.5.4.0', filament_settings_id: ['PLA'], filament_type: ['PLA'],
  compatible_printers: [NAME],
  filament_diameter: ['1.75'], filament_density: [`${PLA.density}`], filament_flow_ratio: ['1'], filament_max_volumetric_speed: ['14'],
  nozzle_temperature: [`${PLA.nozzle}`], nozzle_temperature_initial_layer: [`${PLA.nozzle}`],
  hot_plate_temp: [`${PLA.bed}`], hot_plate_temp_initial_layer: [`${PLA.bed}`],
  close_fan_the_first_x_layers: ['1'], fan_min_speed: ['60'], fan_max_speed: ['100'], overhang_fan_speed: ['100'], fan_cooling_layer_time: ['30'],
  slow_down_for_layer_cooling: ['1'], slow_down_layer_time: ['4'], slow_down_min_speed: ['20'],
  filament_start_gcode: [''], filament_end_gcode: [''], enable_pressure_advance: ['0'],
} as const;
