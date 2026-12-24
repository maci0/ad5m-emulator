# ad5m-emulator

An emulated FlashForge Adventurer 5M Pro: QEMU 11.2.0 models of the Allwinner T113-S3 and both N32G455 boards, a simulated printer attached to their pins, and a three.js view of the result.

**Status: in development.** Of the gates in [docs/PLAN.md](docs/PLAN.md#gates), G1 to G6 and G9 have passed in the native build and G7 in headless Chromium ([docs/wasm.md](docs/wasm.md)): a complete image starts from power on through `boot0`, OP-TEE and U-Boot ([docs/bootchain.md](docs/bootchain.md)), the stock UI shows and reacts to touch, and a print started on the stock UI finishes, with the plastic where a correct machine would put it ([docs/path-comparison.md](docs/path-comparison.md)).

## Run it

1. **Public page:** <https://maci0.github.io/ad5m-emulator/>. Needs a browser. It plays a recording, the official firmware in the native build from power on to a finished print, and asks whether to watch that or to run the real firmware in your browser, with a download of about 120 MB. <https://maci0.github.io/ad5m-emulator/#run> starts it at once, `#run=5.1.9` that version.
2. **One file, from your computer:** the same page, with QEMU as WebAssembly in your browser. Needs Linux on x86-64, nothing to install. Download `ad5m-emulator` from the [release](https://github.com/maci0/ad5m-emulator/releases), then:

   ```sh
   chmod +x ad5m-emulator
   ./ad5m-emulator
   ```

3. **The same from a clone:** needs Linux, git and [Bun](https://bun.sh) 1.5, no build.

   ```sh
   git clone https://github.com/maci0/ad5m-emulator && cd ad5m-emulator
   bun install --frozen-lockfile --cwd web
   bun tools/local.ts --browser
   ```

4. **The native printer, unpacked:** QEMU as a program of its own, faster than in the browser, and shown there. Needs Linux on x86-64, nothing to install. Download `ad5m-emulator-native-linux-x64.tar.gz` from the [release](https://github.com/maci0/ad5m-emulator/releases), then:

   ```sh
   tar -xf ad5m-emulator-native-linux-x64.tar.gz
   cd ad5m-emulator-native-linux-x64
   ./ad5m-emulator
   ```

5. **The same, built from source:** needs also the [packages for the build](docs/running.md#packages-for-the-native-build).

   ```sh
   git clone https://github.com/maci0/ad5m-emulator && cd ad5m-emulator
   bun install --frozen-lockfile --cwd web
   scripts/build-native.sh
   bun tools/local.ts
   ```

Open the address that the last command prints. The first start downloads about 120 MB, among it the official package from FlashForge or a public archive; way 4 only that package, 69 MB. Later starts need no network. `5.1.9` at the end starts that firmware instead of 5.2.0. More in [docs/running.md](docs/running.md).

All ways take the open-source part of the disk from a [release](https://github.com/maci0/ad5m-emulator/releases) of this repository, which also has the source code of these parts.

The native machine keeps what it writes to its disk until `--reset`, takes files, folders or an image as USB stick (`--usb`), and with `--net` this computer reaches the network services of the printer. See [what the printer keeps](docs/running.md#what-the-printer-keeps).

## On the page

These work on the public page and in ways 2 and 3:

- **"Recording" or "Real firmware":** the switch in the header shows which one is on. The recording is on the public page only; ways 2 and 3 show a simulated run in its place. A printer that you have in this browser is offered first when the page opens. Going back to the recording switches the printer off, after a question.
- **Display and power button:** the tab "Display" under "Instruments" shows the printer's display and takes touches while the 3D view is elsewhere. The power button works on the 3D printer, too: the official firmware asks whether to turn off, goes dark after "Yes", and starts again at the next press.
- **The view "Camera"** looks through the printer's own chamber camera, from its place and with its lens. The printer's software gets the same pictures once the camera is switched on in the printer's settings.
- **"Print a G-code file":** puts your own sliced file on the USB stick of the printer and shows the way to it on the display. Dropping the file on the page does the same. The native machine (ways 4 and 5) also takes files straight from OrcaSlicer. See [print your own files](docs/running.md#print-your-own-files).
- **"Print an example":** no G-code at hand? Eight small prints come with the page, from a snowflake of 2 minutes to a small printer of 25. One press puts one on the stick. See [example prints](docs/running.md#example-prints).
- **USB stick:** a stick of your own with a file browser, kept in the browser. It goes in and out of the printer's USB port while the printer runs, with files to print, an update package or [Forge-X](docs/running.md#forge-x). The official updates come with one press, Forge-X with its downloaded file: [ready-made sticks](docs/running.md#ready-made-sticks). See [the stick of the page](docs/running.md#the-stick-of-the-page).
- **The disk is kept** in your browser, so an installed update or Forge-X is there at the next visit. "Reset to factory state" deletes the changes.
- **"Save this printer"** keeps the running printer with its memory, to go on from there later. A printer that was saved with an earlier release goes on in the emulator of that time, which stops as soon as the printer's software erases blocks of its disk. Start such a printer from its disk instead: what it had written is there, as after a power cut.
- **"Copy link to this state"** makes a link that brings another computer to exactly the same state by repeating the run since power on. It holds everything typed or touched on the printer, for example a Wi-Fi password. The run has to start from the factory state: there is no link after a USB stick, once the printer's software has read the camera, for a disk that an earlier run has written to, or for an image of your own.

## Heaters

Tests of the heater faults showed that the stock settings let a heater run for minutes after its sensor has failed. [docs/safer-heater-settings.md](docs/safer-heater-settings.md) lists changed settings for a real printer, measured in the emulator.

## Software and licence

The repository contains no FlashForge software. The emulator reads the official OTA package that you supply, or that `ad5m-emulator`, `tools/local.ts` or the page fetches from FlashForge or the public archive.

Hardware facts come from [ad5m-decomp](https://github.com/maci0/ad5m-decomp). This project is not affiliated with FlashForge. Copyright 2026 Marcel W. Wysocki. Licence: [GPL-2.0-or-later](LICENSE); the eboard bootloader in `firmware/eboard_iap` is under the [MIT licence](firmware/eboard_iap/LICENSE).
