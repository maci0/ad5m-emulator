# The sound of the printer

`web/src/audio/` makes the sound from what the machine does. It contains no
recording. The facts about the real printer come from its firmware, from three
public videos and from the numbers of one test report; the videos were measured
as spectra and are not in this repository.

The author of this code could not listen. Everything here is measured, read in
the firmware or judged by numbers, and each section says which.

## How the real one sounds

| What | Value | From |
|---|---|---|
| Stepper drivers | TMC2209 at all four motors, `interpolate: True`, no `stealthchop_threshold`, so Klipper leaves them in SpreadCycle | `printer.base.cfg` and `printer.cfg` of the stock firmware, `klippy/extras/tmc.py` and `tmc2209.py` |
| Run current | X, Y 0.9 A, Z 0.6 A, extruder 0.8 A | the same files |
| Full steps per mm | X, Y 5, Z 25, extruder 42.6 | the same files |
| Homing of X and Y, 50 mm/s | 249.7 to 250.0 Hz, the rate of full steps, is loudest; half of it 17 to 20 dB lower, a quarter 10 to 38, double 19 to 33 | video 2, three moves from 373 s and one at 10 s |
| Z at 25 mm/s | 312.2 Hz is loudest, half the rate of full steps; 156 Hz 7 dB, 624 Hz 11 dB lower | video 2, 382 and 414 s |
| Travel at 300 mm/s | 1,498.5 to 1,500 Hz; 1,910 Hz at 382 mm/s is 12 to 14 dB weaker | videos 1 and 2 |
| Heat sink fan, 30 x 10 mm | 12,060 to 12,300 rpm, 7 blades: 1,406 to 1,436 Hz | videos 1 and 2 |
| Part fan, 50 x 15 mm blower | 7,820 to 8,050 rpm; its tones lie at 16, 12, 20 and 24 times the turns, 2,086 Hz is loudest, and none at the number of its blades | videos 1 and 2 |
| Its run-up | 94 % of the speed after 1 s, then the rest halves every 0.2 s | video 2 |
| Chamber fan, 120 x 32 mm | 2,954 rpm; tones at 24, 12, 16 and 20 times the turns; most of the noise above 3 kHz | video 2 |
| Filter fans, 40 mm | together 10,024 rpm, 7 blades: 1,169 Hz | video 2 |
| Fan of the power supply | 442 Hz, 9 blades at 2,946 rpm | video 2 |
| Buzzer | end tune 3,516, 4,430 and 4,699 Hz, start tune 1,046 to 2,093 Hz; loud near 3.2 and 4.15 kHz. The emulated firmware plays the same notes within 0.2 % | video 2 |
| Whole printer | 62.3 dB(A) while printing, 54.8 with the heat sink fan alone, 41.1 idle | report 4 |
| Bed heater | pin PB9 of the mainboard, `control: pid`, no `pwm_cycle_time`, so Klipper switches it up to ten times a second. A relay would not last, so it is a semiconductor and silent | `printer.base.cfg`, `klippy/extras/heaters.py`; no ticking of 10 Hz in the videos |

1. [Jay Does 3D Prints, a print of the AD5M](https://www.youtube.com/watch?v=x0PhxTERDz0)
2. [Set-up and first print of the AD5M Pro](https://www.youtube.com/watch?v=cxGOMkSoQ74)
3. [Aurora Tech, review of the AD5M](https://www.youtube.com/watch?v=WgOd8BjTTdQ), used for levels only
4. [Igor's Lab, test of the AD5M](https://www.igorslab.de/flashforge-adventurer-5m-3d-drucker-im-test/6/). The page
   refuses automated reading; the three numbers are from the text a search
   engine quotes

Assumed: the tone of the extruder's motor alone, the fan of the mainboard, the
hum of the supply at 100 Hz, the hiss of the drivers, the run-down of all fans,
how much door and lid take away, and the size of the room.

## From the machine to the loudspeaker

| File | Does |
|---|---|
| `moves.ts` | turns the records of the nozzle's path into the speeds of the four motors |
| `watch.ts` | fans, currents, door and lid, buzzer, servo and touches of the plate from the state of the machine |
| `sound.ts` | sends both to the audio thread once per picture, with the direction and distance of each part from the camera |
| `engine.ts`, `voices.ts` | make the sound there. `voices.ts` holds the measured numbers |
| `worklet.ts` | the engine as an `AudioWorklet` |

**Motion comes from the records of the path, not from the step rates of the
state.** A state is one moment per picture. The records are at most 10 ms long,
end at each change of direction and hold every move of all four motors, homing
included. The sound before this one took the rates of the state. They have a
sign, which it did not know, so it was silent whenever a motor ran backwards.
Without that fault, 2.8 % of the motion of motor A in the published recording
would still have been silent and 30 % more than a semitone off.

**A tone has the pitch of the real machine; its length follows the machine's
clock.** In a browser that clock runs at 0.3 to 1 times real time and changes
all the time. If pitch followed it, every steady move would waver, and the
printer would sound like another one. So a move that lasts 40 ms on the machine
sounds for 80 ms at half speed, as long as the picture shows it. What rings on
by itself (frame, plate, room, buzzer's body) rings in real time.

The engine plays 25 ms behind the picture, and up to 0.35 s more on a page that
draws seldom or unevenly, so that the tones hold between two pictures. When
nothing new comes it holds the last tone for 20 ms and fades. A pause, a look at
an earlier layer, another recording and a jump of more than 0.4 s fade too.

Along x or y both belt motors run at the same rate. Two equal waves cancel or
double, whichever way their phases happen to lie, by up to 50 dB in a test. The
engine keeps the two a quarter of a period apart, so their powers add.

The switch is off until it is clicked, and nothing of the sound is loaded
before. A browser without `AudioWorklet` puts the switch back. In a hidden tab
the sound stops.

## A recording as a sound file

```sh
bun tools/sound/render.ts TRACE_DIR OUT.wav --from 60 --seconds 50
```

It plays a recording ([trace-format.md](trace-format.md)) through the same
engine, picture by picture. `--rate 0.3` and `--rate uneven` act as a slow or
busy computer, `--only motors,part` leaves the rest out, `--open` opens door
and lid.

## Compared with the real one

The same measure on both sides: the videos, and sound files made as above from
the published recording and from the print of the example cube. Levels in dB
against the loudest tone of the row.

| | Real | Ours |
|---|---|---|
| Homing, full steps | 249.7 to 250.0 Hz | 250.0 Hz |
| its partials at 1/4, 1/2, 5/4, 3/2 and 2 times that | -10 to -38, -17 to -20, -15 to -29, -15 to -20, -19 to -33 | -24, -16, -17, -18, -26 |
| Z at 25 mm/s: 156, 312, 624 Hz | -7, 0, -11 | -7, 0, -11 |
| Heat sink fan, blade tone | 1,407 Hz, 19 over the noise beside it | 1,418 Hz, 20 |
| Part fan at 16, 12 and 20 times the turns | 2,086 Hz, 0, -9, -18 | 2,068 Hz, 0, -10, -11 |
| Filter fans | 1,169 Hz, 16 over the noise | 1,167 Hz, 19 |
| Supply | 442 Hz, 15 over the noise | 440 Hz, 13 |
| End tune | 3,516, 4,430, 4,699 Hz | 3,520, 4,435, 4,699 Hz |
| Homing by octaves from 125 Hz to 8 kHz | -2 0 -16 -20 -19 -23 -30 | -2 0 -21 -23 -27 -32 -36 |
| Print by octaves from 125 Hz to 8 kHz | -4 -3 -8 0 -6 -11 -15 and -5 -5 -6 0 0 -7 -14 | -6 0 0 -3 -7 -13 -18 |
| Heat sink fan alone | 54.8 dB(A) | 54 |
| Printing | 62.3 dB(A) | 59 |

The last two are on our own scale: an effective value of 1 in the file stands
for 81 dB(A). It was set so that they come out near the report. A microphone,
its place, the room and another print differ in each video, so differences of a
few dB between octaves say little. Our print is stronger from 250 to 1,000 Hz:
it moves mostly at 40 to 80 mm/s, the filmed one travels at 300 more often.

The files of a print measure -17 LUFS with peaks below -1 dBFS; nothing clips.
On the page, from the camera's usual distance, peaks stay below -9 dBFS.

## What it costs

A print in Chromium with the published machine, on a rented computer with 4
cores that other work kept at a load of 13; windows of 12 s with the switch off,
on, on, off and so on, 12 of each:

| | Sound on | Sound off |
|---|---|---|
| Speed shown | 0.305, spread 0.054 | 0.278, spread 0.065 |
| Thread of the emulator, % of a core | 56, spread 8 | 58, spread 8 |
| Thread of the page | 3.2, spread 0.5 | 3.0, spread 0.5 |
| Thread of the sound | 1.6, spread 0.1 | 0 |

So the sound takes 1.6 % of one core, and the difference in speed is within the
noise. On an idle computer the noise would be smaller; that was not measured.
