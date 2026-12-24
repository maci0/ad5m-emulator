# Printed path against the G-code (gate G5)

`tools/verify/compare-motion.ts` compares deposition records with the path a
correct machine must take, input shaping and pressure advance on.
`compare-path.ts` compares with the lines of the G-code themselves and is for
runs with shaping off.

```sh
bun tools/verify/compare-motion.ts --gcode Cube-PLA-Test.gx \
  --config printer.base.cfg --config printer.cfg --trace DIR
```

`--gcode` takes the `.gx` as it is; its header is skipped. The two config files
are `/opt/config/printer.base.cfg` and `/opt/config/printer.cfg` of the machine
that printed, in this order: the second one overrides and holds the shaper. Take
them from its disk after the print. Without a machine they are in
`opt/config/` of the factory archive (see `docs/PLAN.md`), which the tests
expect unpacked in `.scratch/factory/`. `klippy-print.py` puts the files it used
next to its records. They are vendor files and stay out of git.

The path before the first full position (X, Y and Z) is not known. If a file
opens with moves before that, as OrcaSlicer's purge lines do, compare a copy that
begins later: `G90`, `M83`, then a line with the X, Y, Z reached by then and the
rest of the file.

`SET_VELOCITY_LIMIT` outlasts a print. For a second print without a restart in
between, put the last such line of the first in front of the copy, else the moves
before the file's own line are compared with the limits of the config.

A print with a mesh or a Z offset also needs `--mesh PROFILE` and
`--z-offset=MM`, see below.

## Expected path

`tools/verify/motion-model.ts` computes it from the G-code and the config:

1. Speeds: corner speed, extruder corner speed, Z limits and smoothed
   look-ahead, as Klipper's `Kinematics.md` and `Config_Reference.md` describe.
2. MZV shaper per axis: three pulses over 3/4 of the damped period, each weaker
   by the decay of the vibration. A test shows that it cancels a vibration at
   its frequency.
3. Pressure advance, smoothed with a triangle over the configured time.

4. Mesh and offset, if the print used them: `tools/verify/bed-mesh.ts`, from
   `Bed_Mesh.md`. The mesh adds its height over X and Y, fades if the config says
   so, and splits a long move where the height has changed by `split_delta_z`.

It shares no code with Klipper. While it was written, its speeds were compared
with the plan Klipper reports (`klippy-print.py --plan`); this corrected three
rules, and showed that the fade target is rounded to 0.01 mm. The eight example
prints corrected two more: a row of braking moves never speeds up again, and
where both sides of the look-ahead are equal the last bit decides. Since then all
their 96,728 moves have the speeds of the printer's own `toolhead.py` within
0.01 mm/s. The comparison itself never reads that plan. Commands that it does not
model (arcs, `M220`, a changed shaper) end it with an error.

## What is compared, and the limits

Each record, travels included, is compared with the expected path within 5 ms of
its own time, so it cannot match another line nearby.

| Value | Limit | Reason |
|---|---|---|
| Distance from the expected path | 0.02 mm | The right print stays within 0.0061 mm, half a microstep (0.0125 mm), travels of a whole print within 0.0076 mm. The errors planted below give 0.033 mm or more in both runs |
| Shift of the whole print | 0.05 mm | At most 0.045 mm on `ad5m-boards`, below 0.001 mm in two prints on the full machine; see below. It is the same for every record, so it is measured and judged on its own |
| Filament pushed so far, right within 5 ms of its time | 0.003 mm | 0.0008 mm measured on two whole prints on the full machine, 0.0007 mm on 900 lines; about three times that. One step of the motor is 0.0015 mm. Without pressure advance 0.25 mm |
| Height | 0.02 mm | 0.004 mm measured; shaping does not change it |
| Printing without a record | 1 mm | 0.12 mm in the right print |

Three things are taken from the records and reported, not assumed: the shift, the
length of pauses where the G-code stops the machine (`pausesMs`), and the clock
error between controller and emulator (`driftMs`, at most 100 ppm). A pause
anywhere else fails.

The G-code gives no path for the way to its first point and for homing (`G28`),
which starts at once after the last move. The motion of the G-code ends at the
`G28`, and records before and after it are not compared. The shaper mixes
both into the first and last 9 ms of the print, so these are left out as well.
`outside` gives the number of all these records, and how many of them print. The
alignment follows the expected motion and asks where the machine was at each
moment, so that a few records which fit by chance are no match.

## Timing of the extruder

The motor of the extruder hangs on the second controller, and klippy misjudges
the clock of that controller by some milliseconds. This is normal for the stock
firmware: neither controller publishes `SERIAL_BAUD`, so klippy takes the wire
time for zero, stamps a clock query at the end of a burst of blocks up to 33 ms
too early, and corrects a clock error that does not exist. Logs of a real printer
show the same round trips (3, 16 and 26 ms median, 99th percentile and maximum;
3, 16 and 19 ms here).

In prints on the full machine X and Y kept to the plan within 0.15 ms, the extruder
within 1.0 to 2.7 ms, which is up to 0.1 mm while filament is pulled back at
37 mm/s. So an amount counts as right if it is right within the 5 ms that every
record has, and its limit holds no timing. `filamentWorst` gives the largest
difference with the timing in it, and the speed there; `filamentAtRestMm` the one
while the extruder stands. A large first value beside a small second one means a
clock error, not lost filament.

Errors planted in a whole print with the extruder 2.7 ms late, all rejected: 0.5 %
too little filament, 0.01 mm missing in one record, the extruder 8 ms later still,
20 % less pressure advance, and a clock 200 ppm wrong.

The error does not grow with the length of the print: over 362 s it changes by
0.0002 mm in 100 s.

## Shift from homing

The switches of X and Y are on the second controller, their motors on the first.
Klipper takes the position at the moment the switch closed, so an error between
the two clocks becomes a shift: 1 ms at the second approach of 25 mm/s is
0.025 mm. Switch and motor of Z are on the same controller. In 22 homings on
`ad5m-boards` at 20, 50 and 100 mm/s Z was never shifted (its step is 0.0025 mm), X
and Y by 0 to 0.050 mm, which is 0 to 0.9 ms. The shift did not
grow in proportion to the speed, so the clock is the likely cause, not a proven
one. Klipper describes such homing in `Multi_MCU_Homing.md`.

## Sensitivity

The first 900 lines of `Cube-PLA-Test.gx` (9,583 records), stock Klipper on `ad5m-boards`,
shaping on, and the first 260 lines (3,652 records). Largest distance of printing
records from the expected path, mm:

| Compared with | 900 lines | 260 lines |
|---|---|---|
| the right model | 0.006 | 0.006 |
| no shaper | 0.103 | 0.076 |
| shaper on X only | 0.114 | 0.100 |
| shaper at 40 Hz instead of 47.4 and 46.2 | 0.047 | 0.054 |
| X scaled by 0.1 % | 0.081 | 0.082 |
| 0.05 mm lost on the way (the shift is taken from most of the records) | 0.054 | 0.033 |

20 missing records and 1 % too little filament fail on the filament. A window of 2 or 10 ms instead of 5 gives the same verdict.

The right print is up to 0.102 mm from the lines of the G-code, so a limit of
0.05 mm from the G-code cannot hold with shaping on.

Not seen: the 47.4 and 46.2 Hz of the two axes exchanged (0.012 mm), 47.4 Hz on both (0.009 mm), and a
damping ratio of 0.05 instead of 0.1 (0.010 mm).

## Mesh and Z offset

What `firmwareExe` 5.2.0 sends before each print from its screen, read from its
code (`Print::doPreparation`, `Print::preHeatingPrint`, `Print::delayStartPrint`):

- `BED_MESH_PROFILE LOAD=MESH_DATA`, or `LOAD=default` right after levelling for
  this print. The points are in `printer.cfg`, or in `/opt/config/levelPrint.cfg`
  after levelling for a print; give that file as a third `--config`.
- `SET_GCODE_OFFSET Z=<zProbeOffset> MOVE=1`. The value is `zProbeOffset` in
  `Adventurer5M.json`, 0 if it is missing, plus 0.025 mm when the bed is set to 80 C
  or more.

The neutral image holds no mesh. Klipper answers `Unknown profile [MESH_DATA]` in
its log and prints without one, so its print is judged without `--mesh`.

Two prints on `ad5m-boards` with a mesh of 0.5 mm height difference, one with a
fade, are at most 0.008 mm off the path and 0.005 mm off the height. Largest height error with
an error planted, limit 0.02 mm:

| Error | mm |
|---|---|
| mesh ignored | 0.215 |
| offset 0.03 mm wrong | 0.032 |
| point under the part 0.03 mm wrong | 0.034 |
| X and Y of the mesh exchanged | 0.263 |
| long moves not split | 0.098 |
| fade ignored | 0.112 |

Not seen: a wrong point where nothing is printed, and moves checked for a split
every 5 mm instead of 8 (0.011 mm).

In that whole print (38,826 records compared), 0.03 mm in one record
fails: in the first and the last compared one, in the last one that prints, and in the
middle. So do a record without its filament, 0.5 % too little filament (2.2 mm), an
extruder 3 ms late (0.061 mm) or early, pressure advance 0.025 instead of 0.028
(0.014 mm), 100 missing records at the end and a
print that stops early. The last printing record without its filament fails as well (0.005 mm). The recording may start or end at any record around the print;
the values stay the same.

An error along the line is one of time: 0.03 mm along the first line is 1.5 ms at
its 20 mm/s, within the 5 ms allowed, and passes. Across the line it fails.

## Running it on Klipper alone

`tools/verify/klippy-print.py OUT` prints `$GX` with stock Klipper on
`ad5m-boards`, in the environment of `tests/plant/klippy.sh`, with the commands
of `firmwareExe` (`M23`, `M26`, `M24`). It writes `deposits.bin` and the config
files it used. `--lines N` prints only the first N lines, from
`OUT/print.gcode`. `--config-add FILE --mesh PROFILE --z-offset MM` prints with a mesh.
A whole `Cube-PLA-Test.gx`, 38,857 records, passes: path 0.0085 mm, filament
0.0008 mm, height 0.006 mm, shift 0.012 mm.
 It needs vendor files, so it does not run in CI.
