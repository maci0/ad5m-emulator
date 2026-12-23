# ad5m-emulator

An emulated FlashForge Adventurer 5M Pro: QEMU 11.2.0 models of the Allwinner T113-S3 and both N32G455 boards, a simulated printer attached to their pins, and a three.js view of the result.

**Status: in development.** Of the gates in [docs/PLAN.md](docs/PLAN.md#gates), G1 to G6 and G9 have passed in the native build and G7 in headless Chromium ([docs/wasm.md](docs/wasm.md)): a complete image starts from power on through `boot0`, OP-TEE and U-Boot ([docs/bootchain.md](docs/bootchain.md)), the stock UI shows and reacts to touch, and a print started on the stock UI finishes, with the plastic where a correct machine would put it ([docs/path-comparison.md](docs/path-comparison.md)).

## Run it

1. **Public page:** <https://maci0.github.io/ad5m-emulator/>. Needs a browser. It opens with a recording: the official firmware in the native build, from power on to a finished print. It does not run live there yet.
2. **In your browser, from your computer:** QEMU runs as WebAssembly in the page. Needs Linux, git and [Bun](https://bun.sh) 1.5, no build.

   ```sh
   git clone https://github.com/maci0/ad5m-emulator && cd ad5m-emulator
   bun install --frozen-lockfile --cwd web
   bun tools/local.ts --browser
   ```

3. **Native QEMU, shown in your browser:** needs also the [packages for the build](docs/running.md#packages-for-the-native-build).

   ```sh
   git clone https://github.com/maci0/ad5m-emulator && cd ad5m-emulator
   bun install --frozen-lockfile --cwd web
   scripts/build-native.sh
   bun tools/local.ts
   ```

Open the address that the last command prints. The first start downloads about 120 MB, among it the official package from FlashForge or a public archive; later starts need no network. `5.1.9` at the end starts that firmware instead of 5.2.0. More in [docs/running.md](docs/running.md).

Ways 2 and 3 take the open-source part of the disk from a release of this repository. While none is published, the command says so and stops.

Tests of the heater faults showed that the stock settings let a heater run for minutes after its sensor has failed. [docs/safer-heater-settings.md](docs/safer-heater-settings.md) lists changed settings for a real printer, measured in the emulator.

The repository contains no FlashForge software. The emulator reads the official OTA package that you supply, or that `tools/local.ts` or the page fetches from FlashForge or the public archive.

Hardware facts come from [ad5m-decomp](https://github.com/maci0/ad5m-decomp). This project is not affiliated with FlashForge. Copyright 2026 Marcel W. Wysocki. Licence: [GPL-2.0-or-later](LICENSE); the eboard bootloader in `firmware/eboard_iap` is under the [MIT licence](firmware/eboard_iap/LICENSE).
