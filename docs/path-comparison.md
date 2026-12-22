# Printed path against the G-code (gate G5)

`tools/verify/compare-motion.ts` compares deposition records with the path a
correct machine must take, input shaping and pressure advance on.
`compare-path.ts` compares with the lines of the G-code themselves and is for
runs with shaping off.

```sh
bun tools/verify/compare-motion.ts --gcode Cube-PLA-Test.gx \
  --config printer.base.cfg --config printer.cfg --trace DIR
```

## Expected path

`tools/verify/motion-model.ts` computes it from the G-code and the config:

1. Speeds: corner speed, extruder corner speed, Z limits and smoothed
   look-ahead, as Klipper's `Kinematics.md` and `Config_Reference.md` describe.
2. MZV shaper per axis: three pulses over 3/4 of the damped period, each weaker
   by the decay of the vibration. A test shows that it cancels a vibration at
   its frequency.
3. Pressure advance, smoothed with a triangle over the configured time.

It shares no code with Klipper. While it was written, its speeds were compared
with the plan Klipper reports (`klippy-print.py --plan`); this corrected two
rules. The comparison itself never reads that plan. Commands that it does not
model (arcs, `M220`, a changed shaper) end it with an error.

## What is compared, and the limits

Each record, travels included, is compared with the expected path within 5 ms of
its own time, so it cannot match another line nearby.

| Value | Limit | Reason |
|---|---|---|
| Distance from the expected path | 0.02 mm | The right print stays within 0.0061 mm, half a microstep (0.0125 mm), travels of a whole print within 0.0076 mm. The errors planted below give 0.033 mm or more in both runs |
| Shift of the whole print | 0.05 mm | Homing places the origin only to 0.018 and 0.045 mm in two runs. It is the same for every record, so it is measured and judged on its own |
| Filament pushed so far, right within 2 ms of its time | 0.003 mm | 0.0008 mm measured on a whole print on the full machine, 0.0007 mm on 900 lines; about three times that. One step of the motor is 0.0015 mm. Without pressure advance 0.25 mm |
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

The motor of the extruder hangs on the second controller, whose clock Klipper
corrects all the time (`adj` in its log). In a whole print on the full machine X
and Y kept to the plan within 0.15 ms, the extruder only within 1.2 ms, which is
0.044 mm while filament is pulled back at 37 mm/s. So the amount counts as right
if it is right within 2 ms, and its limit holds no timing. `filamentWorst` gives
the largest difference with the timing in it, and the speed there.

One of five runs, on `ad5m-boards` with three jobs on a busy host, had the
extruder up to 2.6 ms late for 10 s and fails with 0.025 mm, although no filament
is missing while the extruder stands (`filamentAtRestMm` 0.0007 mm). That pair of
values means a clock error, not lost filament.

The error does not grow with the length of the print: over 362 s it changes by
0.0002 mm in 100 s.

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

Bed mesh and Z offset are not modelled. A mesh that is not flat changes the
height, and splits long moves.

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

`tools/verify/klippy-print.py OUT --lines N` prints the first N lines with stock
Klipper on `ad5m-boards`, in the environment of `tests/plant/klippy.sh`, and
writes `deposits.bin` and `print.gcode`. Pass these with `--deposits` and
`--gcode`. It needs vendor files, so it does not run in CI.
