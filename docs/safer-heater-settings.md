# Safer heater settings for a real Adventurer 5M Pro

For owners who edit `printer.cfg` and `printer.base.cfg` by hand.

**All of this was measured in the emulator, not on a real printer.** The
firmware and Klipper are the stock ones; the heaters are a model with estimated
constants. The settings only shorten the time a heater runs without a working
sensor. They do not make it safe to leave the printer alone.

## The problem

With the stock settings Klipper allows 200 s without progress before it switches
a heater off, and accepts readings down to -100 °C. A thermistor that breaks or
comes loose before or during heating leaves the heater at full power for about
200 s, in one case 404 s.

## What to change

Both files are in `/opt/config`. Line numbers are those of the stock files; look
for the section if yours differ. Leave all other lines alone.

`printer.cfg`:

| Section | Line | Old | New |
|---|---|---|---|
| `[extruder]` | 18 | `min_temp: -100` | `min_temp: 0` |
| `[verify_heater extruder]` | 28 | `check_gain_time:200` | `check_gain_time: 20` |
| `[verify_heater extruder]` | 30 | `heating_gain: 10` | `heating_gain: 2` |

`printer.base.cfg`:

| Section | Line | Old | New |
|---|---|---|---|
| `[heater_bed]` | 67 | `min_temp: -100` | `min_temp: 0` |
| `[verify_heater heater_bed]` | 72 | `check_gain_time:200` | `check_gain_time: 60` |
| `[verify_heater heater_bed]` | 74 | `heating_gain: 10` | `heating_gain: 2` |

- `min_temp`: Klipper stops the printer when a sensor reads less. A broken wire
  reads -109 °C. The printer then also refuses to work in a room below 0 °C;
  FlashForge specifies 15 to 30 °C.
- `check_gain_time`: seconds a heater may take to get warmer by `heating_gain`.
- `heating_gain`: the degrees it must gain in that time.

The new values of the last two are Klipper's own defaults.

## How to do it

1. With the heaters off, copy both files to `/data` first. Do not keep the copy
   in `/opt/config` under a name that starts with `printer-`: the start script
   deletes those.
2. Change the six lines, save, run `sync` and restart the printer.
3. Check that the screen shows both temperatures and that nozzle and bed heat up
   as before. If Klipper does not start, put the copies back.

Do not pull a sensor to test it.

## Measured times

From the fault to the moment Klipper switches the heater off:

| Fault | Stock | Changed |
|---|---|---|
| Nozzle sensor broken, during heating | 200 s | 1.3 s |
| Nozzle sensor broken, at temperature | 1.8 s | 1.3 s |
| Bed sensor broken, during heating | 171 s | 1.3 s |
| Bed sensor broken, at temperature | 2.3 s | 1.3 s |
| Either sensor broken, heater off | not noticed | 1.0 to 1.2 s |
| Nozzle sensor loose, before heating | 202 s | 22 s |
| Nozzle sensor loose, during heating | 199 s | 21 s |
| Nozzle sensor loose, at temperature | 7.9 s | 8.9 s |
| Nozzle sensor loose, still slightly warmed | 404 s | 22 s |
| Bed sensor loose, before heating | 202 s | 62 s |
| Bed sensor loose, during heating | 170 s | 59 s |
| Bed sensor loose, at temperature | 19.2 s | 18.9 s |

Each case ran at least four times. The times differ by up to 2 s between runs,
except for the bed sensor that comes loose during heating with the changed
settings: 53 to 62 s.

"Loose" means still wired but off the part, so it reads the air. At temperature
other limits decide, which stay as they are.

The stock screen refuses to heat or print with a broken sensor. It accepts a
loose one, and showed no message after Klipper had switched off (watched for 38
to 98 s, stock settings). If a temperature stays low while something should be
heating, switch the printer off.

## False alarms

A sound printer must not be stopped. In the emulator, from rooms of 15 and 25 °C:

- Nozzle to 280 °C: no false alarm, with a heater that needs 30 s and one that
  needs 91 s to 200 °C.
- Bed to 110 °C: no false alarm with a bed that needs 50 s to 60 °C.
- A very slow bed (341 s to 60 °C) reached 110 °C in the room of 25 °C, after
  22 minutes. In the room of 15 °C Klipper stopped it at 99 °C, after about
  1310 s. By calculation the stock settings stop the same bed earlier, after
  932 s, and for every target from 95 °C up; the new ones only at 110 °C.

If your bed stops with "Heater heater_bed not heating at expected rate" near its
highest temperatures, choose a lower target or a warmer room. If it happens at
60 °C, look for a fault first.

Stock Klipper also switches the heaters off after 10 minutes without a print or
command (`idle_timeout`), which such a slow bed can hit. These settings do not
change that.

## After a firmware update

An update puts `printer.base.cfg` back: when the version in `/root/version` is
not its own, the stock program replaces the file with its built-in copy. The bed
limits are then stock again, without a message. `printer.cfg` kept its changes.
This was tested by changing the version file, not with a real update. A normal
restart keeps both files.

After every update, look at both files and change the lines again if needed.

## Undo

Copy the two saved files back to `/opt/config`, run `sync` and restart. Or put
the old values from the tables back by hand.

## Source

Test cases: `tests/plant/safety.ts`, `tests/plant/ui-faults.ts` and
`tests/plant/sweep-runaway.ts`. Results: [provenance.md](provenance.md),
2026-12-23.
