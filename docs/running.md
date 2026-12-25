# Running the machine on your computer

## The program

    curl -fsSL https://raw.githubusercontent.com/maci0/ad5m-emulator/main/scripts/install.sh | sh
    ad5m-emulator

on Linux and macOS, and in PowerShell on Windows

    irm https://raw.githubusercontent.com/maci0/ad5m-emulator/main/scripts/install.ps1 | iex
    & "$env:LOCALAPPDATA\Programs\ad5m-emulator\ad5m-emulator.exe"

The first line installs one file for you alone, without root or administrator: the
latest [version](https://github.com/maci0/ad5m-emulator/releases/latest) of the
program, or a newer one over an older. If its directory is not in PATH, it says how
to start the program. The second line starts the printer in a native QEMU and prints
the address of the page that shows it. Ctrl-C ends it, and so does closing the window.

You can also download the file from the release and start it anywhere:

| System | File | Start |
|---|---|---|
| Linux, x86-64 | `ad5m-emulator-linux-x64` | `chmod +x` it; a double click opens a terminal |
| macOS 13 or later, Apple silicon | `ad5m-emulator-macos-arm64` | `chmod +x` it, then in Terminal |
| macOS 13 or later, Intel | `ad5m-emulator-macos-x64` | the same |
| Windows 10 or later, x86-64 | `ad5m-emulator-windows-x64.exe` | a double click opens a window |

The program has no paid signature, so a file that a browser has downloaded gets a
warning at its first start. In Windows, "More info" and then "Run anyway" starts it. In
macOS, close the message and choose "Open Anyway" in System Settings under Privacy &
Security. Do this only for a file from the release page above.

### macOS

The program is built for macOS 13 or later, on Apple silicon and on Intel. Tried on
macOS 15 with both processors, on computers of GitHub: installing with the line above, a
new printer to its home screen, two more starts with the kept printer, updating and going
back. Not tried: macOS 13, 14, 26 or later; a file that a browser has downloaded, so also
not the warning above; a print.

From power on to the home screen it took 51 to 71 s on an Apple M1 and 145 to 203 s on
an Intel Core i7-8700B, three starts each. The printer itself counts 35 s there.

### Linux

It needs glibc and nothing else. The same parts were tried as a normal user in containers of Debian 11 and 13, Ubuntu 22.04
and Fedora 43 without any package added, and on Arch-based CachyOS. On AlmaLinux 8
they were only started, not watched to the home screen. Alpine has another C
library: there the program does not start. The processor has to be of about 2008 or
later. `flock`, which keeps two machines off one disk, comes with util-linux and is
part of these systems. Where it is missing the program says so, and `--fresh` works
without it.

### What it downloads and where it keeps it

| The first start downloads | From | Size |
|---|---|---|
| `qemu-system-arm` and `qemu-img` for the system | our release | 16 MB, Windows 12 MB |
| recipe and base pack, our part of the disk; eboard bootloader | our release | 46 MB |
| official package | FlashForge's server, else the public archive, or `--ota FILE` | 69 MB |

- The program knows size and SHA-256 of each and checks them at every start.
  A download that breaks off is tried again and goes on where it stopped. Later
  starts need no network.
- What it downloads can be deleted. The printers that it keeps lie apart from it:

  | | Program | Downloads | Printers |
  |---|---|---|---|
  | Linux | `~/.local/bin` | `~/.cache/ad5m-emulator/local` | `~/.local/share/ad5m-emulator/printers` |
  | macOS | `~/.local/bin` | `~/Library/Caches/ad5m-emulator` | `~/Library/Application Support/ad5m-emulator/printers` |
  | Windows | `%LOCALAPPDATA%\Programs\ad5m-emulator` | `%LOCALAPPDATA%\ad5m-emulator\cache` | `%LOCALAPPDATA%\ad5m-emulator\printers` |

  Downloads and printers take about 500 MB at first, and what a printer writes on top.
  The first start asks for 2 GB of free space, with `--fresh` for 800 MB. With less it
  stops and says how much is missing.
- In Linux `XDG_CACHE_HOME=DIR XDG_DATA_HOME=DIR` before the command names other
  places, also on another disk. With `XDG_CACHE_HOME` alone the printers stay there too.
- v1.0.0 kept the printers among the downloads. The first start of a newer version
  moves them and leaves a link in the old place, so that v1.0.0 still finds them
  after `update --rollback`. A link that you made there yourself stays and is used as
  it is. If both places have a printer of the same name, for example after a
  `--reset` with v1.0.0, neither is touched: the one in the new place goes on, and
  each start names the other one until you delete or move one of them. `--reset`
  then deletes the one in the new place and makes a new printer; the other one stays
  where it is.
- `--help` lists the options, those of `bun tools/local.ts` among them. `5.1.9`
  starts that firmware instead of 5.2.0; it has a base pack of its own, 46 MB.
- `--browser` runs QEMU as WebAssembly in the browser, as the public page does.
  Choose "Run the real firmware" there. The browser then keeps the printers, see
  [The port of the page](#the-port-of-the-page).
- `--qemu FILE` takes another native `qemu-system-arm`, with its `qemu-img` beside
  it, for example one that you built.
- Printers of the archive `ad5m-emulator-native-linux-x64.tar.gz` of v0.4.0
  were kept in the place of v1.0.0 and move in the same way. That archive has
  no successor and can be deleted.

### Updates

    ad5m-emulator update

installs the latest version; `upgrade` is the same. `update --check` only tells
whether there is one. `update --rollback` goes back to the version before, which
an update keeps as `ad5m-emulator.previous` (`.previous.exe`) beside the program. The line that
installs the program does the same as `update`.

- A printer that runs goes on with the version that it was started with. Kept
  printers stay, whichever version you use.
- If anything fails, the program that was there stays: no network, a wrong
  checksum, a full disk, or a new version that does not run on this computer.
- The checksum finds a download that is broken. It does not help against somebody
  who has taken over the project's GitHub account: it comes from there too.
- At the start, and every 6 hours while it runs, the program asks GitHub for the
  number of the latest version, and tells you in the terminal and on the page if it
  is newer. It installs nothing by itself, says nothing if there is no network, and
  sends nothing about you or your computer. `--no-update-check` or
  `AD5M_NO_UPDATE_CHECK=1` in the environment switches that off.

### Remove it

The last line of each deletes the kept printers. There is nothing else. Linux:

    rm ~/.local/bin/ad5m-emulator ~/.local/bin/ad5m-emulator.previous
    rm -r ~/.cache/ad5m-emulator
    rm -r ~/.local/share/ad5m-emulator

macOS:

    rm ~/.local/bin/ad5m-emulator ~/.local/bin/ad5m-emulator.previous
    rm -r ~/Library/Caches/ad5m-emulator
    rm -r ~/Library/Application\ Support/ad5m-emulator

Windows, in PowerShell:

    Remove-Item -Recurse $env:LOCALAPPDATA\Programs\ad5m-emulator
    Remove-Item -Recurse $env:LOCALAPPDATA\ad5m-emulator\cache
    Remove-Item -Recurse $env:LOCALAPPDATA\ad5m-emulator

## From a clone

    bun install --frozen-lockfile --cwd web
    scripts/build-native.sh
    bun tools/local.ts

The last command gets what it needs, writes the disk, starts the official
firmware in the native QEMU and prints the address of the page that shows it.
Ctrl-C ends all of it. `bun tools/local.ts 5.1.9` starts that firmware instead of
5.2.0. QEMU cannot be built in a directory whose path has a space or a colon.

`bun tools/local.ts --browser` needs no `build-native.sh`: it serves the page of
the public site from this computer, and QEMU runs as WebAssembly in the browser.
Choose "Run the real firmware" there, or add `#run` to the address: the start then
begins at once. Before that the page shows its simulated run; the recording of the
public site is not included.

| Part | From | Size |
|---|---|---|
| recipe and base pack | release named in `web/src/disk/published-packs.json` | 46 MB |
| eboard bootloader; with `--browser` also QEMU | same release | 66 kB; 6 MB |
| official package | FlashForge's server, else the public archive, or `--ota FILE` | 69 MB |
| disk, only for the native QEMU | written from the above | 209 MB |

- Everything is kept in `build/local`, about 330 MB. Size and SHA-256 are checked
  at every start, and a file that is damaged or half written is made again. When
  all are there, nothing is asked from the network. Delete the directory to start
  over.
- The check of the disk covers its data, not the parts that are empty.
- While the list of published files is empty, `--release DIR` names a directory
  made by `tools/verify/packs.ts stage`.
- With `--browser` a file that does not come is asked for again, and the page
  then says which one and offers "Try again", see
  [Files that do not come](wasm.md#files-that-do-not-come).
- All servers listen on 127.0.0.1 only. The machine has no network.
- `--port N` sets the port of the page, see [below](#the-port-of-the-page). The settings below are those of
  `live.ts`, which takes the disk too:
  `bun tools/bridge/live.ts build/local/disk-5.2.0.img --mcus build/local/control-5.2.0 --iap build/local/eboard_iap_64k.bin --flash-boot`.

### Print your own files

Any `.gcode` for the Adventurer 5M Pro, for example from OrcaSlicer with its
profile "Flashforge Adventurer 5M Pro". Three ways:

1. **From the page**, in the browser and with the native machine: press "Print a
   G-code file" or drop the file on the page, then follow the note to the green
   button on the display. More under
   [Print a G-code file from the page](#print-a-g-code-file-from-the-page).
2. **On a stick from the start**, native: `bun tools/local.ts --usb FILE.gcode`.
   On the display: the printing symbol on the left, the tab with the USB stick,
   the file, the green button. More under [USB stick](#usb-stick).
3. **From the slicer**, native: `bun tools/local.ts --net`, then as below.

#### From OrcaSlicer to the official firmware

On the printer's display, once for each kept printer: the gear on the left, the
second tab, "Ethernet", and the switch on. The terminal then says that the
interfaces for slicers answer at 127.0.0.1, ports 8899 and 8898.

In OrcaSlicer, the Wi-Fi symbol beside the printer opens "Physical Printer":

| Field | Value |
|---|---|
| Host Type | `Flashforge`. The profile starts with `Octo/Klipper` |
| Hostname, IP or URL | `127.0.0.1`, without a port |
| "Serial Number", and "API Key / Password" for the check code | both filled in, or both empty |

- Both filled in: OrcaSlicer uses the newer interface at port 8898 and waits
  until the printer has the file. The check code is the "Printer ID" on the
  display: gear, second tab, "Network Mode". The display does not show the serial
  number; the answer of
  `printf '~M115\r\n' | timeout 3 nc 127.0.0.1 8899` has it as `SN`. A printer
  from the published disks has `AD5MTWIN0001` and `00000000`.
- Both empty: it sends to port 8899, only good for small files here. By its
  source it lets the printer close the file 3 s after sending the last part. The
  machine took 0.3 to 1.3 MB per second on a computer with other work, so the end
  of a 3 MB file came too late: it was cut off or missing, and the display said
  "File does not exist". For such a file fill in both fields, or press "Print a
  G-code file" on the page.
- "Upload" puts the file into the printer's own memory, the first tab behind the
  printing symbol. "Upload and Print" starts it too. A list that is open on the
  display does not show new files: leave it and come back.
- The tab "Device" opens the web page of a printer. The official firmware has none,
  so it says "Connection refused". With `http://127.0.0.1:8081/?action=stream` in
  the field "Device UI" it shows the chamber camera, if that is
  [switched on](#network).
- The search for printers does not find it: it asks the local network, and this
  printer is not there.
- OrcaSlicer has both ports built in. If another program has one, the terminal
  names a free one, which is of use to other clients only.

#### From OrcaSlicer to Forge-X

For a printer with [Forge-X](#forge-x) and its Ethernet switched on. Its G-code
needs `START_PRINT` and `END_PRINT`: the profile of OrcaSlicer has neither, and
the print would end with "Must home axis first". Under "Machine G-code" in the
printer's settings, replace the start and the end:

    START_PRINT EXTRUDER_TEMP=[nozzle_temperature_initial_layer] BED_TEMP=[bed_temperature_initial_layer_single]

    END_PRINT

Under "Physical Printer" choose the Host Type `Octo/Klipper` or
`Moonraker (Klipper)`, with `127.0.0.1:7125` and nothing else. For Fluidd in the
tab "Device" enter `http://127.0.0.1:8080/` in the field "Device UI". Fluidd and
Mainsail take files too.

### The port of the page

With `--browser` the page is always at
`http://127.0.0.1:17325/`. The browser keeps what the printers write, and it
keeps it per address: under another port, or as `localhost`, they are not there.

- If the port is taken, the start stops and says so. It does not take another
  one by itself. It also says if the program there is this page, already running.
- `--port N` sets another port. Use the same one each time.
- `--port 0` takes any free port, a different one at each start.

Without `--browser` the disk is a file in `build/local`, and the page takes a
free port.

### What the printer keeps

The native machine keeps what it writes to its disk, so an update or a setting
is still there at the next start.

- What a printer was made with is in `.img.machine` beside its disk: the mode of its
  eMMC and its transfer times, with the fields of the page ([wasm.md](wasm.md), "Mode of
  the eMMC" and "Transfer times of the eMMC"). A printer made with v1.0.0 has no such
  file, one of v1.1.0 no transfer times, and both go on without. A file with something
  that the program does not know stops the start. Copy both files together.
- It writes to `build/local/kept-VERSION-RECIPE.img`, a copy of the factory disk
  `disk-VERSION.img`, which stays untouched. The copy needs about 210 MB, and
  grows with what the printer writes. Each version has its own.
- A start goes on with the printer of that version that was used last, also
  after a new release: its disk keeps the base that it was made with. `--new`
  makes a new printer from the present release beside it, `--printer NAME` goes
  on with a certain one. The name is the RECIPE part of the file; the start lists
  the others.
- `--reset` goes back to the factory state: it names version, date and size of
  the kept disk, deletes it and starts. If several printers of the version are
  kept, it needs `--printer NAME` and deletes only that one.
- With `--browser` the browser keeps the printers. The server has the recipes of
  earlier releases for them, 77 kB each, and gets a pack or an emulator of one
  only when such a printer starts: the first time that needs the network.
- `--fresh` starts from the factory state once and keeps nothing.
- One machine at a time can use the kept disk of a version. A second start is
  refused; with `--fresh` it works.
- Ctrl-C is a power cut for the printer. Wait until it has finished writing, for
  example after an update. Closing the terminal counts as Ctrl-C, unless the
  start was `nohup bun tools/local.ts > printer.log &`: the printer then goes on,
  the address is in `printer.log`, and `kill` ends it. If QEMU itself
  is killed, all that it has written is there. The disk goes to the medium every
  5 s, for a crash of this computer.
- In the browser a closed or crashed page loses nothing that the printer has
  written. A power cut or crash of this computer can lose about the last second
  before it, and more if its disk is slow, though the printer takes these writes
  for safe. Its file system repairs most of that at the next start, but damage is
  possible. "Reset to factory state" is then the way out. After an install, wait
  some seconds before you switch the computer off.
- With less than 300 MB of free disk space the printer waits; the terminal and the
  page say so. It goes on by itself when there is more. A stick from the page that
  would leave less than 500 MB is refused.
- The flash of the two controller boards is not kept. It starts with the images
  of the factory disk each time. If the kept disk holds other images, the start
  prints a warning.

### The start in the browser

The printer starts from power on like the real one: boot loader, U-Boot, kernel,
system. "Watch it start" shows it, and "Console" under "Instruments" has the text
from the first line.

- The console is the serial port of the main board, UART3 at 115200 baud, which
  boot loader, U-Boot and Linux share. The two controller boards have none: their
  serial ports carry the traffic with the main board, and their SWD pins are for a
  debugger.
- The published disks have a loader of ours instead of FlashForge's `boot0`, so its
  two lines differ from a real printer's. OP-TEE is built from public sources and
  has the same bytes as the printer's, see [bootchain-own.md](bootchain-own.md).
- Any key stops U-Boot at its own prompt if it comes before "Starting kernel".
  `boot` goes on. U-Boot waits 3 s for that key, as on the printer. Disks up to
  v1.2.0 do not wait. A page skips these seconds during the start, so press the key
  at once.
  In the browser the first start shows its console only after U-Boot has ended.
  There, open the tab "USB stick", press "Restart the printer", go to "Console"
  and type.
- `poweroff` typed in Linux halts the system, and the machine stays on, as on the
  printer. The power button switches it off.
- An image of your own starts from its own boot loader, or directly with the
  kernel if it has none that the boot ROM would take. The start panel says which.
- A state that was saved, or a link that was made, before 2026-12-25 has the
  kernel started directly, without U-Boot.
- The recording has the console text of the whole start, from the first line too.
- In rare cases the emulator stands still for good, also in a printer that runs.
  After 30 s without any movement the page says so over the picture. "Start again"
  ends the emulator and starts the same once more on a new page: a saved printer
  from its saved state, a link from its beginning, any other printer from power on
  with its kept disk. An image of your own has to be chosen again.
- A later release can replace an emulator that has a fault. A printer that was saved
  in the old one, or a link that was made there, then goes on in the new one, and the
  saved state stays as it is. If the new one cannot open it, the page offers
  "Continue in the emulator that saved it".

### Display and power button

- The tab "Display" under "Instruments" shows what the printer's display shows
  and takes the same touches, wherever the 3D view looks.
- The power button works on the 3D printer, beside the display, as "Power" in
  the bar and in that tab. It is down for as long as you hold it, a click for
  0.3 s, and for at least 50 ms on the clock of a slow printer.
- The view "Display" shows the display. In a picture that is wider than high it
  shows the power button and the USB port beside it too.
- The official firmware then asks "Do you want to turn off the printer ?".
  After "Yes" it cuts its own supply: display, light, fans and motors are off,
  and the bed and the nozzle cool down. The button starts it again, and so does
  "Restart the printer".
- Forge-X does not ask: one press switches the printer off at once, also during
  a print.
- "Shutdown" in Fluidd (three dots, "Host") does the same. Forge-X's display has
  no entry for it.
- Forge-X lowers the pin that cuts the supply first and calls `sync` and
  `poweroff` after it. Here the supply goes 0.1 s after the pin, so the file
  systems are not unmounted, and the next start replays their journals. How long
  the real board holds on is not known.
- Without a running printer the button opens the start panel. A native machine that
  has ended is started again in the terminal.
- A state saved with v0.3.0 or earlier goes on in the emulator of that
  release, which ends when the printer cuts its supply. The page says so and
  offers to start the printer again, then in the present emulator.
- How long the real button has to be held to start the printer is not known.

### USB stick

    bun tools/local.ts --usb Adventurer5M.gcode --usb more/
    bun tools/local.ts --usb stick.img

puts a stick into the port before power on: up to 10,000 files and folders with
2 GB together, or one raw image. If the printer will start nothing from it by
itself, the terminal says so, with the reason for a package it does not take.
The printer gets a copy and what it writes there is lost at the end; the
originals stay as they are. While the machine runs, "USB stick in" under
"Controls" on the page takes this stick out. The page has a stick of its own,
which goes in with the same switch.

#### Print a G-code file from the page

"Print a G-code file" takes `.gcode`, `.gx` and sliced `.3mf` files. For a print
without a file of your own see [example prints](#example-prints). It stands in
the bar at the bottom while real firmware runs, else under "Controls", in the
start panel and in the card that opens with the page. A file dropped on the page does the same. It goes
to the top of the page's stick, beside what is there, and the stick into the
port. If no real firmware runs, the file waits on the stick and the page offers
the start. When QEMU runs in the browser, reloading or closing the page ends the
printer; the browser asks first. The page then shows the display and names the way:

- Official firmware: the printing symbol on the left, the tab with the USB
  stick, the file, the green button.
- Forge-X reads a stick only on a disk whose recipe says so, see
  [Forge-X](#forge-x). On the others print with the official firmware instead.

The way disappears when the print starts or the stick comes out.

- Refused, with the reason: models such as `.stl`, a `.3mf` that is not sliced,
  binary G-code, empty files, and what does not fit on the stick.
- Sliced for another printer or another bed: a warning, the file is added.
- While Forge-X runs: a file that moves the print head before `START_PRINT` or
  `G28` gets a note that Forge-X stops it, in the place of the way. Its display
  lists `.gcode`, `.g` and `.gco` only, so `.gx` and `.3mf` get a note too.
- Emoji, and scripts that the display of 5.2.0 does not draw, for example Hebrew,
  Arabic, Thai and Devanagari, are taken out of the name. The display of Forge-X
  draws less: Cyrillic and the Latin letters of western Europe. For it Greek,
  Chinese, Japanese and Korean signs go too, and other accents fall away.

#### Example prints

"Print an example" stands in the card that opens with the page, in the start panel
and in the tab "USB stick" of the instruments. One press does what "Print a G-code
file" does with a file of yours, in the browser and with the native machine.

| Example | What to watch | Layers | Time | Filament |
|---|---|---|---|---|
| Snowflake | The quick one: short, fast strokes | 5 | 2 min | 0.25 m |
| First layer | Squares over the whole bed, seen best from above | 1 | 6 min | 0.78 m |
| Name plate | The plate first, then only the letters | 19 | 7 min | 1.22 m |
| Cube | The classic of 20 mm with X, Y and Z: walls, filling, lid | 100 | 9 min | 1.17 m |
| Vase | One wall in a spiral, the nozzle never stops | 161 | 10 min | 1.73 m |
| Bridges | Four spans in the air, 10 to 40 mm | 74 | 10 min | 1.12 m |
| Hinge | Two leaves in one print that move at once | 42 | 11 min | 1.69 m |
| Small printer | This printer in small, which prints a cube itself | 198 | 25 min | 4.87 m |

- The times are the slicer's, by the clock of the printer, which needed 3 to 11 % less.
  Before that the official firmware homes, heats the bed and the nozzle and measures
  the height with the nozzle at 140 °C, about 6 minutes. Forge-X also cleans the
  nozzle and needed 8 minutes. In a browser the clock is often slower than yours:
  the header says by how much.
- WebKit, the engine of Safari, gets much slower after the first print, also when
  the printer is switched off and on. Reload the page before the next one: the
  printer keeps its disk. Seen in Playwright's WebKit on Linux; Safari was not tried.
- An example is loaded when it is chosen, 12 to 105 kB, and checked by its SHA-256.
  On the stick it is `Snowflake-example.gcode`, so it takes the place of no file of yours.
- All are for PLA and the 0.4 mm nozzle. Their start code has the `START_PRINT` that
  Forge-X needs; the official firmware passes over it.

The models, the settings of the slicer and the code at the start and the end of a
print are our own, under the licence of this project, and stand in `tools/examples`.
`bun tools/examples/make.ts [NAME...]` makes the G-code, the pictures and
`web/src/examples/list.json` again. It needs OrcaSlicer 2.5.4 on the `PATH`, or its
program in `ORCA`, and gives it a data directory and a home of its own.

#### Ready-made sticks

Under "Put on the stick", in the tab "USB stick" of the instruments and in the
start panel, one press each brings an install package:

- "Official 5.2.0" and "Official 5.1.9": FlashForge's update packages, 69 MB each,
  from the public [archive](https://github.com/maci0/ff5adm-fw-archive). An update
  to the other version, or the same one once more.
- "Forge-X 1.4.2", 76 MB: the public page has an unchanged copy of the
  [release](https://github.com/DrA1ex/ff5m/releases/tag/1.4.2), by permission of
  its author. On the page of `bun tools/local.ts --browser` the program on your
  computer downloads it from the release.

If Forge-X does not come, the page says why. Then "Download it from GitHub" and
press "Choose the downloaded file", or "Try again". A page that was built
without the package starts the download of your browser at the press: GitHub does
not let a web page load the file itself.

The browser keeps Forge-X once it was loaded or chosen, so the next time needs no
download and no network. "Delete the kept package" frees the 76 MB; the stick
and the printer keep what they have, and "Factory state" does not touch it.
Nothing is kept if the browser has less than 1.5 GB left, since the printer's disk
grows to about 1 GB with Forge-X. A private window can be too small for the install:
Chromium gives a page there 5 to 7 % of the computer's memory, about 1 GB of 16 GB.
The page finds that out before it asks for the restart and says so; use a normal
window then.

Forge-X is not made by us. It is under GPL-3.0, but some programs in it are
closed source under its `LICENSE-BINARIES.md`, and it has a few files of
FlashForge. The page "Licences" has its licence texts and says where the source
code of its parts is.

Every package is checked by its SHA-256. It goes on the stick and the stick into
the port, and the page offers the restart at which the printer installs it.
Of several packages the official firmware installs the newest, Forge-X the first
by name; the page names the one, and both before it knows which firmware starts.
Forge-X also takes a package with a space in its name and one that ends in
`.tar.xz`; the official firmware takes neither.
Forge-X needs one start of the official software first: until then the page keeps
the stick out, and puts it in and asks once that start is done.

At "Upgrade completed!" of an official update, untick "Plugged in" and press
"Restart the printer", both in the tab "USB stick". The printer writes the
firmware of its controllers and restarts once more by itself. With Forge-X on the
printer they are written before "Upgrade completed!", there is no second restart,
and Forge-X stays. For the end of a Forge-X install see [Forge-X](#forge-x).

A printer in this browser keeps the disk that it was made with, so the page then
names both versions: "firmware 5.2.0 (delivered with 5.1.9)". "Factory state"
goes back to the delivered one. A window that stores nothing goes on naming the
version that it was started with.

#### The stick of the page

The page has one USB stick, in the browser and with the native machine alike. It
is 8 GB large, formatted with FAT32, and empty at first. It takes up to 20,000
files and folders. "Files on the stick"
under "Controls" and in the start panel, or the tab "USB stick" of the
instruments, shows what is on it: add files or folders, also by dropping them,
make folders, rename, download, delete. A file dropped anywhere else on the page
goes to the top of the stick, and the stick into the port.

- "Plugged in", "USB stick in" and a click on the USB port of the printer in the
  3D view put it in and take it out, at any time and before power on.
- A change while it is in takes it out for about a second. The page asks first
  if the printer has just read from it, or prints and may do so from the stick:
  the official firmware copies a file before it prints, Forge-X does not. A warm
  or moving printer counts as printing here and for "Restart the printer", since
  the page cannot tell a paused print from one that has just ended. The restart
  also asks for 10 s of the printer's clock after a touch on its display: a
  print is copied before anything moves.
- Files, folders and whether it is in stay in this browser between visits, apart
  from the disks of the printers. "Factory state" does not touch them. They take
  as much room as the files have. In a private window, or in a second tab while
  the first has the stick, it ends with the page.
- On a busy disk the native machine can need seconds to write the stick. The page
  says so until the stick is in the port.
- The native page knows its stick again after a reload while the machine runs.
  It has another port at every start, which is another place for the browser, so
  its stick starts empty. With `--port N` it is the same each time.
- What the printer writes to it or deletes on it is in the list once it is out,
  and the page says so. As with a real stick, let the printer finish first. If
  the page is closed or loaded again with the stick in, they are in the list at
  the next visit. A saved printer of v0.2.0 goes on in the emulator
  of that time, which does not hand these writes over; the tab says so.
- Where the file system is damaged after that, whole files are taken over and
  nothing is deleted.
- A single `.img` file can stand in place of the files as a whole stick. The tab
  lists what is in it if its file system is FAT32.
- After it was in the port, there is no link to the state of the printer, and the
  printer cannot be saved while it is in. Do not take it out for that while
  Forge-X prints from it: the print stops and cannot be resumed. A stick that is
  in when a link is opened goes into the port once the run of the link is over.

### Network

`--net` connects the printer to a network of its own. This computer reaches it
at ports of 127.0.0.1, and nobody else does; the printer has no way out
([network.md](network.md)). These ports are passed on:

| Service | In the printer | On this computer |
|---|---|---|
| Fluidd, and Mainsail under `/mainsail/` | 80 | `http://127.0.0.1:8080/` |
| Moonraker | 7125 | `http://127.0.0.1:7125/` |
| SSH, password `root` | 22 | `ssh -p 2222 root@127.0.0.1` |
| Interface for slicers, with serial number and check code | 8898 | `127.0.0.1:8898` |
| Interface for slicers, G-code lines | 8899 | `127.0.0.1:8899` |
| Chamber camera, while it is switched on | 8080 | `http://127.0.0.1:8081/?action=stream` |

If a port is taken, a free one is used. The terminal prints each address when
its service answers for the first time. The first three are of
[Forge-X](#forge-x), the two for slicers of the official firmware, the camera of
both. Port 8899 asks for no password: every program on this computer can print
through it.

The camera of the official firmware is switched on under the gear, fifth tab,
"Camera". The page has to stay open, because it draws the picture. This firmware
answers `?action=stream` only, not `?action=snapshot`.

With two printers at once, or a Klipper of your own at port 7125, the second gets
other ports. Its Fluidd and Mainsail then show the first printer, or none: these
pages ask port 7125 whatever port they came from. In Fluidd press the menu at the
top right, "Add printer", and enter the address of Moonraker from the terminal.
Mainsail has no such field.

### Forge-X

Tried with Forge-X 1.4.2 on the published disks of 5.2.0 and 5.1.9, in the
browser and in the native QEMU.

- On the page: "Forge-X 1.4.2" among the [ready-made sticks](#ready-made-sticks).
  Another version: take the package for the Adventurer 5M Pro from the
  [releases of Forge-X](https://github.com/DrA1ex/ff5m/releases) and drop it on the page once the printer has started,
  then press "Restart the printer" in the tab "USB stick". Forge-X 1.4.1 refuses
  5.2.0 and says so on the display; on 5.1.9 it runs, and 1.4.2 updates it from
  the stick.
- Native: download the package from the same releases, run `bun tools/local.ts`
  once until the printer is ready, Ctrl-C, then
  `bun tools/local.ts --usb PACKAGE --net`.

At the end the screen shows "INSTALLATION COMPLETE" and asks for the stick to be
removed. Untick "Plugged in" in the tab "USB stick", which takes the stick out, then press
REBOOT on the printer's display. With the stick still in, the printer installs
again. The first start of Forge-X then goes on to its welcome screen. In the
browser the note over the picture names the next step, until that start is over.

| Step | Native | In the browser |
|---|---|---|
| Install | about 3 minutes | 4 to 5 minutes |
| First start of Forge-X | less than 2 minutes | 5 to 6 minutes |
| Later starts | not measured | 3 minutes |

One computer, the install in the browser three times, the rest once. On a rented
computer with four processors, other work on them and no graphics card the install
took 7 minutes and the first start 10. In the browser the disk then holds 990 MB.

Forge-X needs a base system with glibc 2.25: a disk whose `recipe.json` has
`"add_ons": true`, or an image of your own printer. The disks of the first
release, v0.1.0, do not have it; the page says so beside a Forge-X package.

- Before Forge-X is installed on a new disk, start the official software on it
  once. The installation needs the `printer.cfg` that this start writes.
- Let a start of Forge-X finish before you restart the printer, reload or close
  the page, or press Ctrl-C: wait until the printer's clock is a minute past the
  welcome screen. After a start that was cut short, the next one runs the official
  software once; restart the printer again and Forge-X is back. A cut in the
  first seconds opens Forge-X's recovery menu instead: press REBOOT there, twice.
- If the first start after the install was cut before Forge-X had patched
  Klipper, the official start shows "E0120: Restarted" and Klipper does not run.
  Forge-X 1.4.2 has then put its settings into `printer.cfg`, and the unpatched
  Klipper refuses them. Restart the printer: Forge-X starts and patches Klipper.
- The network is off at first, unless Ethernet was on in the official software
  before the install. On the welcome screen press I'LL SET IT UP MYSELF, then SKIP
  SETUP; on the home screen NETWORK, then ETHERNET. The choice is kept.
- **The chamber camera**, native with `--net`: send `SET_MOD PARAM=camera VALUE=1`
  in the console of Fluidd or Mainsail. Fluidd then shows Forge-X's own entry
  `4gx_camera`. Mainsail asks port 80 for it, not 8080, and shows an error until
  the entry has these addresses:

      http://127.0.0.1:8080/webcam/?action=stream
      http://127.0.0.1:8080/webcam/?action=snapshot

  The page draws the picture, about one per second of the printer's time, so it
  has to stay open. On disks of earlier releases the entry is missing, because
  their base has no `sqlite3`: add a camera with these addresses in Fluidd.
- The printer's display at `http://127.0.0.1:8080/screen/` works only with an
  image of your own printer. On the published disks it shows "NO SIGNAL":
  Forge-X needs Allwinner's `libvencoder.so` for it, which we do not publish.

- On a disk whose `recipe.json` has `"forge_x_usb": true`, the display lists the
  G-code files of a USB stick with FAT or ext2 to ext4. As far as we know this
  does not work on a real printer with Forge-X 1.4.2: it asks a program,
  `lsblk`, that neither the printer nor Forge-X has, and our base adds it. We
  have not tried it on a printer. On other disks no stick is found.
- Forge-X needs its own start and end in a G-code file, `START_PRINT` and
  `END_PRINT`, see [its text on slicing](https://github.com/DrA1ex/ff5m/blob/main/docs/SLICING.md).
  A file sliced with OrcaSlicer's own profile for this printer does not home the
  axes: the official software does that before it prints, Forge-X heats up and then
  says "PRINT FAILED".
- Forge-X leaves the camera off after an install.
- It dims the display when nobody has touched it for about a minute. A touch
  lights it up again; the tab "Display" says so.
- To take Forge-X off again, put an empty file `REMOVE_MOD` on the top of the stick
  and restart the printer; `REMOVE_MOD_SOFT` keeps its settings. `SKIP_MOD` starts
  the official software instead, as long as the stick is in. See
  [its text on removal](https://github.com/DrA1ex/ff5m/blob/1.4.2/docs/UNINSTALL.md).

#### Hardware tuning

Forge-X's recovery menu can change the clock of the processor and the mode of the
eMMC, and give the system 7 MB more memory (EXTRA RAM). To open it, restart the
printer while the display says REBOOT THE PRINTER NOW TO ENTER RECOVERY, then press
SYSTEM / DIAGNOSTICS and HARDWARE TUNING. RESTORE STOCK there takes everything back; do that before you
install an official update. [Forge-X's text](https://github.com/DrA1ex/ff5m/blob/main/docs/RECOVERY.md#hardware-tuning)
explains the steps.

New printers of v1.2.0 and later have an eMMC whose transfers take time and a
processor that gets warm with load, so that the tests in that menu measure
something. There is no switch for it, neither on the page nor in the program;
`tools/bridge/live.ts` without `--timed` starts one without.

- On the page a printer whose disk was kept from before gets it from its next start
  on. A saved printer that goes on, and a link, stay as they were.
- In the native program a printer that was made before stays without it.

Tried natively with Forge-X 1.4.2 and its own tool. The settings in the
tables were armed, started, verified, tested and accepted; then another was armed, a
power cut in its trial brought the accepted ones back, and a rollback ended in the
stock state. Extra RAM
gave 117,636 kB instead of 110,404, alone and together with 1392 MHz. On the display
1104 MHz was set, tested, accepted and taken back with RESTORE STOCK; the official
update to 5.2.0 then installed from a stick. The legacy chip is an option of the
emulator, `-M emmc=legacy`, see [Clock settings](#clock-settings).

| Processor | Points | Memory read, MiB/s |
|---|---|---|
| 1008 MHz, stock | 480 | not noted |
| 1104 MHz | 542 | 1510 |
| 1200 MHz | 573 | 1631 |
| 1392 MHz | 677 | 1891 |

| eMMC | Chip | Read, MiB/s | Write, MiB/s | |
|---|---|---|---|---|
| 25 MHz HS200, stock | `hs200` | 11.4 | 8.3 | a printer: 11.5 and 8.3 |
| 50 MHz high speed | `hs200` | 22.8 | 12.8 | calculated |
| 50 MHz high speed | `legacy` | 23.2 | 12.9 | calculated |
| 50 MHz HS200 | `hs200` | 23.0 | 12.9 | calculated |
| 50 MHz DDR52 | `hs200` | 44.8 | 17.6 | calculated |
| 50 MHz DDR52 | `legacy` | 44.4 | 17.6 | calculated |
| 100 MHz HS200 | `hs200` | 45.5 | 17.7 | calculated |
| 150 MHz HS200 | `hs200` | 67.7 | 20.4 | calculated |

- "Calculated": the model of the eMMC has two numbers that no data sheet gives,
  0.1 ms per command and 32 µs per KiB written. They were chosen so that the stock
  setting reads and writes like the printer that Forge-X compares with. The faster
  modes follow from them and were not measured on a printer.
- The tool shows about twice the speed of a stock printer at the stock clock: 480
  points, natively and in the browser, where its printer has 240. An instruction
  takes 1 ns at 1008 MHz here, whatever it does; a real core also waits for its
  memory. Compare two settings with each other, not with a printer.
- With the stock settings the test of the processor says "inconclusive". The stock
  device tree has neither `cpufreq` nor a thermal zone, so the test sees no clock
  and no temperature. By its source it says the same on a printer.
- The temperature is a guess: 45 °C at the menu in a room of 25 °C. At 1392 MHz the
  test of one minute reached 64 °C there. In a room of 45 °C it passed 70 °C, the
  kernel went down to 1008 MHz, and the tool said "throttled"; the clock came back
  when the chip had cooled.
- With the transfer times the stock home screen comes 3.5 to 4.2 s of the printer's
  time later, and the install of Forge-X takes about 160 s instead of 80. Your
  computer does not wait for it while it is behind the printer: in Chrome on a
  slow computer the home screen came after about 140 s with and without them. A
  print is as exact as without.
- A faster processor costs your computer more: a busy core at 1392 MHz executes
  1.38 times as many instructions per second of the printer.

#### Where the time of an install goes

One install of Forge-X 1.4.2 on 5.2.0 with the transfer times and one without, natively,
2026-12-25, in seconds of the printer. The card's time is calculated from a trace of
every command.

| Part | With | Card busy | Without |
|---|---|---|---|
| Restart to the installer's first line: start, copy from the stick, unpack | 35 | 27 | 11 |
| Installer, by its own log | 130 | 101 | 69 |
| Together, to the last picture | 165 | 128 | 80 |

- It writes 943 MiB and reads 190 MiB: the unpacked package has 775 MiB, and the
  official updater first copies the package to the disk and unpacks it. The bus, 25 MHz
  and 4 lines in the vendor's device tree, needs 97 s for that with any chip. The
  programming takes 31 s and the delay of the commands 0.4 s.
- How the model divides the chip's part between commands and bytes does not matter
  here. The mean write is 541 KiB, and 534 KiB in the test that the two numbers come
  from: with all of it per command the writes take 111 s, with all of it per KiB 112 s.
  A chip that programs while the bus transfers would need 80 s, and the install by
  estimate 140 s. The author's numbers do not tell which it is.
- A printer probably needs longer than 165 s, because its processor is slower. With
  one that is 1.6 to 2.5 times slower the estimate is 175 to 258 s, if processor and
  card overlap as they do here. Nobody has timed an install on a printer for this.
  Forge-X's `/opt/logFiles/installer.log` has a time in each line.
- Do not use the busy time in `/proc/diskstats`: it said 36 s here instead of 128. The
  kernel of the printer counts only the 10 ms steps in which a request begins or ends
  (`update_io_ticks()`, `block/bio.c`).

### Build the program

    scripts/build-local.sh

writes `build/ad5m-emulator`, 60 MB: `bun tools/local.ts` as one file, with the
built page, `published-packs.json` and `tools/native-parts.json` as they are at that
moment. It needs neither git nor Bun.

- QEMU is not in it: it is GPL-2.0-only as a whole, and the file contains Bun, so
  as a whole it is under the GPL version 3 or later. `native-parts.json` names
  release, size and SHA-256 of the native QEMU for each system. Without an entry
  for a system the program there has only the way with `--browser`.
- `--licences` prints the licences of the file and of the parts that it downloads
  from our releases.
- The same source tree and Bun 1.5.0 give the same bytes, in any directory.
- It is compiled to machine code by `bun compile --trim`, which Bun calls
  experimental. `EXECUTABLE=build/ad5m-emulator bun test tools/local.test.ts`
  tests the file.
- `bun compile` builds only for the system it runs on. Other systems are not
  tried.

`scripts/build-bundle-qemu.sh` builds the native QEMU for it into
`build/bundle-qemu`:

- It needs docker and builds in a container of Debian 13 with
  the packages of a fixed day and with glib, pcre2, zlib and libslirp from pinned
  archives, takes `qemu/` as it is, and leaves out VNC, PNG and all machines but
  those of the browser build. `qemu-system-arm` then has 12 MB and needs no library.
- In a start up to 28 s of printer time, with
  `-icount shift=0,sleep=on,align=on`, it took 75.6 and 75.8 s of processor time,
  and `build/native/qemu-system-arm` of the same source 79.5 and 79.8 s. The runs
  were made in pairs on a Ryzen 9 9950X that was busy with other work.
- The same source gives the same bytes.

### Packages for the native build

Each list was tried in a container of that release: clone, these packages,
`scripts/build-native.sh`. With 3 cores the build takes 2 to 3 minutes; it
downloads the source of QEMU, 184 MB, once. As root:

Debian 13 and Ubuntu 24.04:

    apt-get install --no-install-recommends git ca-certificates curl unzip xz-utils \
        patch build-essential ninja-build pkg-config python3-venv flex bison \
        libglib2.0-dev libpixman-1-dev libpng-dev libslirp-dev

Fedora 43:

    dnf install git curl unzip xz patch gcc make ninja-build pkgconf-pkg-config \
        python3 flex bison diffutils glib2-devel pixman-devel libpng-devel \
        libslirp-devel

Arch Linux:

    pacman -S --needed git curl unzip base-devel ninja python glib2 glib2-devel \
        pixman libpng libslirp

`curl` and `unzip` are also what the installer of Bun needs. The containers built
QEMU only; the machine itself ran on Arch-based CachyOS, x86-64. Other
distributions, other processors, macOS and Windows were not tried.

## With an image of your own

Needed: the QEMU build (`scripts/build-native.sh`), the eboard bootloader
(`scripts/build-iap.sh`), an eMMC image from `tools/image`, and the controller
images of an [unpacked OTA package](#by-hand). No vendor file is in the
repository. One command runs the printer and shows it in the browser: the 3D
view, the display with touch, the instruments and the plastic.

    scripts/build-native.sh
    scripts/build-iap.sh
    tools/bootchain/own/build.sh build/bootchain-own
    bun install --frozen-lockfile --cwd web
    bun tools/bridge/live.ts DISK.img --mcus CONTROL_DIR

Open the address that the last command prints. Ctrl-C ends QEMU, the bridge and
the page server. `DISK.img` and `CONTROL_DIR` are the same as below; changes to
the disk are discarded.

- The machine starts from power on with the boot area of
  [bootchain-own.md](bootchain-own.md). `--flash-boot` uses the boot chain that
  the image holds, `--direct` or `--kernel FILE` starts the kernel without one.
- The page names the machine "Real firmware, native" and shows its own time and
  how many of its seconds pass per second. Below 1 the host is too slow for real
  time; the printer does not notice.
- When the machine ends or the connection is lost, the page says so over the last
  picture.
- The page can be opened late or reloaded: the bridge keeps the plastic and the
  console text from before.
- The console takes a login only on an image of which you know the root password.
  That of the official firmware was set by FlashForge, with Forge-X it is `root`.
- Page and bridge listen on 127.0.0.1 only. The address holds a token that allows
  control of the machine, so do not pass it on. The page takes it out of the
  address bar and keeps it for the tab. A page from any other address, the
  public site included, does not connect.
- `--attach FILE` shows a machine that already runs, given the file of
  `run-native.sh --twin FILE`. Tested with `tools/bridge/fake-twin.c` only.
- What the machine shares with the bridge, 8 MB, is a file in a directory
  `/dev/shm/ad5m-twin-...`, deleted at the end; what a killed start left goes at
  the next one. Without room there it is in `.scratch/live-...`. QEMU writes to it
  all the time, and on a busy disk each write can stop the machine for seconds:
  give `run-native.sh --twin` a file in `/dev/shm` too.

## By hand

    mkdir -p .scratch/ota
    tar -xf OTA.tgz -C .scratch/ota
    for f in .scratch/ota/{control,kernel}-*.tar.xz; do tar -xf "$f" -C .scratch/ota; done
    scripts/build-iap.sh
    scripts/run-native.sh --kernel .scratch/ota/uImage --disk DISK.img --mcus .scratch/ota

After `bun tools/local.ts`, `build/local/ota-5.2.0.tgz` and
`build/local/disk-5.2.0.img` can be `OTA.tgz` and `DISK.img`. `CONTROL_DIR` in this
document is the directory with `Mainboard-*.bin` and `Eboard-*.hex`, here
`.scratch/ota`. The device tree and boot logo are the files next to the kernel. The UART3 console is on the terminal; Ctrl-C quits.
Changes to the disk are discarded unless `--write` is given. Without `--mcus`
no controller board answers. `--help` lists the other options.

This starts the kernel directly. For the start from power on, with `boot0`,
OP-TEE and U-Boot, see [bootchain.md](bootchain.md).

## Clock settings

`--icount` sets how virtual time passes. It takes QEMU's `-icount` options.

| Setting | Effect | Use |
|---|---|---|
| `shift=0,sleep=on,align=on` | Virtual time follows executed instructions and does not run ahead of the wall clock | Default of `run-native.sh` and `live.ts` |
| `shift=1,sleep=on,align=on` | The same with half the instructions per virtual second | A slower host |
| `shift=1,sleep=off` | As fast as the host can, idle time is skipped | Tests; default of `full-stack.ts` |
| `off` | Virtual time is the wall clock. On a busy host Klipper can miss its 5 s limit for the connection to a controller; the display then shows "E0120: Restarted" | Boot without controller boards |

- `shift=N`: one instruction takes 2^N ns. `shift=0` gives 1000 M and `shift=1`
  500 M instructions per virtual second, shared by both A7 cores and both
  controllers. With larger values Klipper gets less CPU time: the guest was 95,
  91 and about 51 % idle on the home screen at shift 1, 2 and 3.
- At `shift=1` the chamber light stays off after the start, though its button on
  the screen is blue. The stock UI switches the light on about 14.5 s after it
  starts Klipper, without asking whether Klipper is ready; here Klipper needs
  about a second longer and refuses the command. The first press on the button
  then only changes the button, the second turns the light on. At `shift=0` the
  light comes on by itself. So it does on a real printer, as far as its logs
  tell: in both starts looked at, Klipper refused no command at the time the
  light was switched on.
- A host on which the page stays below 1 can choose
  `--icount shift=1,sleep=on,align=on`. It then loses the light at the start. No
  such host was measured.
- With `--mcus` both commands set `-global n32g455-tim.burst-us=200`, which
  bundles the 100 kHz timer interrupts of the controllers. Append
  `-- -global n32g455-tim.burst-us=0` to `run-native.sh` to switch it off.
- `align=on` prints "The guest is now late by ... seconds" when the host is too
  slow. The guest then falls behind the wall clock. Its own time stays
  consistent, so the controllers and Klipper do not notice.
  When the host has time to spare again, the guest makes up all of it and its
  clock runs fast meanwhile: 1.4 to 2 virtual seconds per second after a start
  that was 85 s late.
- With `off` a pause of the host reaches the guest. Klipper then loses the
  controllers and shuts them down.

Virtual seconds per wall second with the page open, on a Ryzen 9 9950X with other
work running. QEMU of `92b6061`, image of 5.2.0, `burst-us=200`, `sleep=on,align=on`.
Home is 60 s on the home page, print is 120 s from the first plastic on. The
lowest value is that of a 5 s step, the load the one-minute average at the end of
each window:

| Setting | Run | Home, settled | Home, lowest | Print, mean | Print, lowest | Light after the start | Load, home / print |
|---|---|---|---|---|---|---|---|
| `shift=0` | 1 | 1.00 | 1.00 | 1.00 | 0.90 | on | 5 / 6, 5 |
| `shift=1` | 2 | 1.00 | 1.00 | 1.00 | 0.99 | off | 3 / 3, 3 |
| `shift=1` | 3 | 1.00 | 1.00 | 1.00 | 0.97 | off | 2 / 3, 3 |
| `shift=0` | 5 | 1.00 | 1.00 | 1.00 | 0.99 | on | 6 / 2, 3 |
| `shift=0` | 6 | 1.00 | 1.00 | 1.00 | 0.92 | on | 2 / 5, 9 |

Both settings keep real time here. After a slow step the machine catches up in
the next one, and its time never stood still for more than 41 ms. `align=on`
hides spare speed, so the table does not say how much slower a host may be. Run 4
has no print; see the ledger.

A service such as `ananicy-cpp` can put `bun` into the idle scheduling class at
nice 16, and a QEMU that `live.ts` starts can inherit both, so that other work
goes first; this puts the QEMU with process number `PID` back, as root where the
nice limit (`ulimit -e`) is below 20:

    chrt --all-tasks --other --pid 0 PID
    renice -n 0 $(ls /proc/PID/task)

Judge a run by its virtual time, not by the wall clock.
[performance.md](performance.md) shows where the host time goes.

An idle controller halts and leaves its instructions to the other CPUs. The
machine property `idle-skip` (default on) does that. `-M ad5m,idle-skip=off`
makes the controllers spin like the hardware.

The stock kernel runs the eMMC of the emulated printer in high speed at 3.3 V.
Forge-X's tuning tool does not expect that mode at 25 MHz and refuses to verify a
trial at the stock speed of the eMMC. It knows two kinds of chips, and the option
`emmc` of `-M ad5m` selects one:

- `emmc=hs200` runs in HS200 at 1.8 V. The printer whose speeds the tool compares
  with has it.
- `emmc=legacy` offers HS200 and refuses it. The stock kernel then runs it in its
  slowest mode at 3.3 V, and a tuned one in high speed.

The clock is 25 MHz with both until Forge-X changes it. A transfer takes no time,
unless `-global t113-smhc.timing=on` gives it the time of clock, width and chip.
The sensor in the processor says 45 °C, unless `-global t113-ths.heat=on` makes
it follow room, clock and load. Results are under
[Hardware tuning](#hardware-tuning).

## Unattended runs

`tests/soc/full-stack.ts` runs the stock software until a virtual time and
judges it:

    bun tests/soc/full-stack.ts --kernel uImage --dtb sunxi.dtb --disk DISK.img \
        --mcus CONTROL_DIR --iap build/iap/eboard_iap_64k.bin \
        --until 300 --limit 900 --query 60 --shot 290 --out .scratch/run

- `--until` is in virtual seconds, `--limit` in wall seconds.
- `--shot T` saves the screen, `--tap T:X,Y` touches it.
- `--query N` asks klippy for its state every N virtual seconds, and `T:CMD`
  runs a command. Both need an image without a root password.
- The disk is opened through an overlay and is not changed.
- Klipper's log is read with `e2fsck` and `debugfs`, in the package `e2fsprogs`.

It prints `PASS`, or the reasons why the run does not count, and exits with 0 or
1. A run passes when Klipper configured both controllers, logged no shutdown and
measures both clocks within 0.1 % of 144 MHz. With `--query` it must also be
ready at each question, and without `--tap` both heaters must read 15 to 40 °C.
The header of the script lists the files it writes. `deposits.bin` goes to
`tools/verify/compare-motion.ts` ([path-comparison.md](path-comparison.md)).

## Installing from a USB stick

`tests/usb/install.ts` installs packages one after another, each as a visitor
does it: stick in, power on, install, stick out, power off and on.

    AD5M_MCU_DIR=CONTROL_DIR bun tests/usb/install.ts DISK.img .scratch/install \
        Adventurer5MPro-5.1.9.tgz

It prints a line per step and saves a picture. The disk is not changed; the
changes go to `disk.qcow2` in the work directory. The firmware looks for a
package only while it starts. After a stock update the next start also flashes
both controllers and restarts by itself.
It needs mtools, dosfstools and `sfdisk`: on Ubuntu and Debian the package
`fdisk`, elsewhere util-linux.

For Forge-X see [above](#forge-x).

`tests/usb/stick-page.mjs` does a stock update on the built page in Chromium.

`tests/usb/cut.ts` resets the printer at random moments while it writes, and
checks the journal and both ext4 partitions with e2fsck after each reset. With
`--looks 700` it checks copies of the disk made while the printer writes, which
finds a torn write sooner. It needs a file system with reflinks.

## Known open point

The kernel once stopped printing at about 3.2 s of its own time, in a run
without `-icount`. The cause is not known. It did not come back in about 80
boots. `tests/soc/stall-hunt.ts` boots repeatedly and saves the CPU state when
the console stays quiet.
