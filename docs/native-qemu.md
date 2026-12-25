# The native QEMU programs and the program that starts them

How `tools/bridge/machine.ts` and `qemu-system-arm` work together on each system.

| System | Built by | Files |
| --- | --- | --- |
| Linux x64 | `scripts/build-bundle-qemu.sh` | `qemu-system-arm`, `qemu-img` |
| Windows x64 | `scripts/build-port-qemu.sh windows-x64` | the same with `.exe` |
| macOS arm64, x64 | `scripts/build-port-qemu.sh macos-arm64`, `macos-x64` | `qemu-system-arm`, `qemu-img` |

Each file needs only libraries of the system. The two do not look for each
other or for anything beside them, so they can lie in any directory under any name.

## Interface

| | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Twin file | `-M ad5m,twin=PATH` | same | same |
| Console | `-chardev socket,id=con,path=PATH,server=on,wait=off -serial chardev:con` | same | same |
| QMP | `-qmp unix:PATH,server=on,wait=off` | same | same |
| Longest path of a socket | 107 bytes | 103 bytes | 107 bytes |
| Pause | SIGSTOP, SIGCONT | same | QMP `stop`, `cont` |
| End | SIGTERM | same | QMP `quit` |
| End with the parent | `setpriv --pdeathsig KILL` | `-run-with exit-with-parent=on` | a child of `Bun.spawn` ends with it |

- A comma in a path is doubled, as in all arguments of QEMU.
- `-S` starts the machine paused. It takes `cont` and `quit` then.
- The starter reads and writes the twin file with plain file operations. QEMU
  has it mapped. The starter deletes it after QEMU has ended: Windows refuses that earlier.
- macOS: `exit-with-parent` sends SIGTERM to itself. A QEMU that is stopped by
  SIGSTOP acts on it only after SIGCONT.
- QEMU does not lock a raw disk on Windows. The starter has to.
- A raw disk never gets longer than the disk of the machine. On Windows it does not
  get smaller again either: what the printer deletes stays in use in the file. Tried in
  Wine with a disk of 64 MiB, ten times filled, discarded and written at random places.
- After `stop` the twin file stays readable and does not change.
- `stop` answers after the disk is flushed (`do_vm_stop` in `system/runstate.c`; read,
  not measured). The event `STOP` comes before the flush, and the answer does not tell
  that a flush failed. `quit` flushes too.
- Without `-rtc` the machine takes the date from the computer, in UTC, on every system.

A start that fails ends with exit code 1 and the reason on stderr, after the
name of the program. That goes for a twin file, socket or disk that cannot be made
or opened. `quit` ends with 0.

## Equal numbers

The plant models calculate with doubles. All native programs are compiled with
`-ffp-contract=off` and use `log`, `exp` and `pow` of musl and `cbrt` of glibc
(`scripts/maths`). `scripts/port/probe/maths.c` runs the models; its output has to
be `scripts/port/probe/expected.txt` on every system. `scripts/maths/test.sh` checks
that with and without FMA.

The Linux file of v1.0.0 has the functions of Debian's glibc, which depend on FMA.
With FMA the thermistor model differs in the last bits: 1533 of 3 million values,
by 2 units in the last place at most, and one of the 4095 temperatures where the
reading of the converter changes, by 3e-14 degrees. A printer saved with that file
went on with the same serial bytes and times under both, from 4 to 11 s.
The first file of the printer, printed with both from the start of the machine to the
end at 845 s, gave the same serial bytes and times and the same pieces of plastic.

## Saved machines

A machine saved on Linux loads on Windows and the other way round, and runs on
like one that was never saved. Tried with the guest of `scripts/port/guest.S`, the Windows program
in Wine. QEMU for Windows cannot save to `file:`; use a socket. The same
holds for the firmware 5.2.0 saved at 5 s, but QEMU on the other system has to find the
factory disk: a `disk.qcow2` made in Wine names it as `Z:/...`, and Linux needs
`qemu-img rebase -u` first. Not tried: a machine saved by the page. On Windows Server 2025 and on
macOS 15, arm64 and x64, a machine saved on Linux loaded and ran on the same.

## Trying a build

`scripts/port/start.ts` starts a build, pauses it, ends it and prints a hash over
the serial lines, which has to be equal on every system. `scripts/port/disk.ts`
makes the factory disk for it. The firmware 5.2.0 gave the same hash up to 6 s on
Linux and in Wine.

## The files of a release

All from one commit, from a clone without changes:

```sh
JOBS=2 CPUS=2 scripts/build-bundle-qemu.sh             # build/bundle-qemu/
JOBS=2 CPUS=2 scripts/build-port-qemu.sh windows-x64   # build/port-qemu/windows-x64/
scripts/build-port-qemu.sh macos-arm64                 # on a Mac with Apple silicon
scripts/build-port-qemu.sh macos-x64                   # on the same Mac
```

Only `qemu-system-arm` and `qemu-img` are published. `maths` is for tests.

| | Two builds of one commit |
| --- | --- |
| Linux, Windows | the same files bit for bit: two computers, two directories, images built anew. `maths.exe` has the time of the build in it |
| macOS arm64, x64 | the same files bit for bit, in two directories of one computer. The tools come from the Xcode and Homebrew of the runner and have no pinned version; `tools.txt` names them |

## Speed

In our measurements on two processors, the Windows version was about as fast as
the one for Linux: rented server computers, the start of the firmware 5.2.0 from
2.2 to 6 s, no print and no home screen. The processor matters more than the
system: from 1.8 to 3.4 s per virtual second there. Before 2.2 s the bootloader
polls a timer, which measures the locks of the system and little else.

On macOS 15, the same part of the firmware, seconds per virtual second:

| Processor | |
| --- | --- |
| Apple M1 (virtual computer) | 2.2 and 2.8 |
| Intel Core i7-8700B, not idle | 4.7 and 4.9 |

With `align=on` a slice of the processor thread also ends at the next timer of the
real time clock. The main loop runs those timers. While it is late, the slices are
empty: the thread takes locks and runs nothing of the printer. Patch 0169 takes that
end away in the build for macOS. From power on to the home screen of the firmware
5.2.0, 35 s of the machine, the program took 357 and 304 s without it and 67 and 63 s
with it (Apple M1, virtual computer with 3 processors, macOS 15); 99 % of the slices
were empty without it, 0.1 % with it. On a rented Linux computer the two builds
took 57 and 60 s, and 58 and 58 s. `bun scripts/port/late.ts --qemu DIR --work DIR`
tests it with a main loop that is made late; that test has only passed on Linux. On Linux and Windows the end is still
there; to take it away needs a proof that the runs stay equal.

Not tried on macOS: versions 13 and 14, a file downloaded with a browser
(quarantine), a print.
