# tools/image

Builds the emulated AD5M Pro eMMC image (`disk.img`) and the recipe (`recipe.json` and `base.pack`) the browser rebuilds it from. The recipe format is in [docs/PLAN.md](../../docs/PLAN.md).

| File | Purpose |
|---|---|
| `build-disk.ts` | rootfs + OTA to `disk.img` |
| `make-recipe.ts` | `disk.img` + OTA to `recipe.json` and `base.pack` |
| `verify-recipe.ts` | rebuilds every sector from the recipe and compares it with `disk.img` |
| `fsmap.ts` | GPT, FAT32 and ext4 block maps, read from the image |
| `assemble.ts` | writes the disk as the page assembles it, with the code of `web/src/disk` |
| `component-list.ts` | licence, source and size of every component in a pack, and its source archives |
| `licence-data.ts` | data and texts of the licence page (`web/src/licences`), from the root file system, the source archives and `licence-sources.json` |
| `qemu-notices.ts` | notices of the files that are compiled into one build of QEMU, for `qemu-notices/`, which `licence-data.ts` puts on the licence page |
| `archives.ts` | finds, loads and reads source archives; needs GNU tar |
| `geometry.ts` | partition table, GPT and U-Boot environment |
| `open-source.tsv` | publishing evidence for files in `base.pack` |
| `boot-area.tsv` | publishing evidence for the boot area, by SHA-256 |

## Build a disk image

Needs e2fsprogs 1.47.1 or later with libarchive, and mtools.

```sh
bun tools/image/build-disk.ts --rootfs ROOTFS.tar --ota Adventurer5MPro-5.2.0.tgz --out .scratch/disk.img
```

- The OTA must be 5.2.0, checked by SHA-256. Use `--ota-version 5.1.9` for the older one, or `--ota-sha256` for a version `geometry.ts` does not list.
- The output is a sparse raw image of 7,818,182,656 bytes. Equal inputs give equal bytes.
- `p1` is FAT32 with the kernel, device tree and boot logos of the OTA. `p2` and `p3` are U-Boot environments. `p4` and `p5` are zero. `p6` is the ext4 rootfs with the OTA installed. `p7` is the ext4 user partition.
- `--boot-area DIR` also writes the output of `tools/bootchain/build.sh`: every entry of its `layout.json`, and nothing else. An entry with a wrong SHA-256, or one that touches a partition table or a partition other than `p2` and `p3`, stops the build. An environment in the area replaces the generated one. Without this option the image has no boot loader and needs `-kernel`.
- `--rootfs` takes a tar, whose owners and modes are kept, or a directory, whose files all become 0:0 because its owner is whoever unpacked it. OTA files are installed as 0:0. No root is needed: `mke2fs -d` reads a tar.
- `/proc`, `/sys`, `/dev`, `/dev/pts`, `/dev/shm` and `/tmp` are created if missing. The build stops if a mount point in the image's `/etc/fstab`, or `/data`, `/mnt`, `/run` or `/root`, does not exist.
- Files with personal or unit data are left out, the printer identity is neutral, and the build stops if the serial, name or LAN code of the source unit is in the image.
- Files are installed as `flashforge_init.sh` and the `run.sh` of each package do, with four differences: no key pair and no `Update` flag (see below), no `play`, `start.img` and `end.img`, which the updater only uses while it runs, and `/opt/PROGRAM/ffstartup-arm` is installed. The library package tests for `ffstartup-mipsle`, which it does not have, and so never copies the ARM file. Printers have it from the factory, with the bytes of the OTA and mode 0755. `auto_run.sh` starts the UI with it.
- `/etc/shadow` is the one of the OTA.
- The MCU `Update` flag is removed, so the first boot does not flash the MCUs.
- `/opt/private.pem`, `/opt/key.priv` and `/opt/key.pub` are absent, and no boot step makes them. In `firmwareExe` 5.1.9 and 5.2.0 only `PolarClient::registerDevice` and `PolarClient::handleCmdWelcome` refer to the keys, both after Polar Cloud's server sends `welcome`, and only the Factory Reset button (`MachineInfo::on_btnReset_clicked`) runs `create-rsa.sh /opt/`. A USB update makes them too, in `flashforge_init.sh`. This is read from the code, not tried on a running machine. `--generate-key` adds a random pair for local use, which ends reproducibility.

## Build and check a recipe

```sh
bun tools/image/make-recipe.ts --disk .scratch/disk.img --ota OTA.tgz --out-dir .scratch/recipe --manifest ROOTFS-manifest.tsv [--boot-area DIR]
bun tools/image/verify-recipe.ts --disk .scratch/disk.img --recipe-dir .scratch/recipe --ota OTA.tgz --file firmwareExe
```

Files identical to an OTA member are mapped to the OTA. Every other non-zero block goes to `base.pack` and needs one of:

- filesystem metadata, taken from the filesystem's own structures;
- bytes `build-disk.ts` generates, compared by content;
- a manifest entry.

FlashForge and NetEase names are refused even if a manifest lists them. If anything is left, the tool writes nothing, prints a table of every blocking file and exits 1. `--allow-local` packs it anyway and sets `local_only`.

`add_ons` is true if the root file system has glibc 2.25 or newer, `/bin/bash`, `/usr/bin/python3` and an `/opt/klipper/start.sh` that returns, which Forge-X needs. The tool reads that from the disk (`add-ons.ts`) and prints what is missing as `add_ons_need`; there is no option for it. `forge_x_usb` is true if in addition the first `lsblk` in `/sbin`, `/usr/sbin`, `/bin` and `/usr/bin` is a program of its own: Forge-X asks it for the file system of a stick, and the applet of BusyBox knows no options. `seed` is the sector in `/etc/init.d/S00seed`, left out without that script. `verify-recipe.ts` refuses a recipe that differs in any of the three.

A manifest is a tab-separated file with the header `path component version licence source` and optionally `sha256`. `path` is relative to the rootfs and may be a glob (`*` also matches `/`), `source` is a URL, `version` may be empty. With `sha256`, the file on the disk must match. `data/` stands for `p7` and `boot-resource/` for `p1`.

A boot area is refused too, unless `make-recipe.ts --boot-area DIR` gets the same directory and `boot-area.tsv` has a row `boot-area/NAME` with the `sha256` of that entry. A glob is not enough. The rows are those of `tools/bootchain/own/build.sh` ([docs/bootchain-own.md](../../docs/bootchain-own.md)). Any change to that build needs new rows, and the new hash in `tools/verify/derive-open-blocks.ts`. The area built from the stock parts must not get rows, see [docs/bootchain.md](../../docs/bootchain.md).

`ota.sources` lists FlashForge's server and the public archive for every version in `geometry.ts`; the URLs are in `make-recipe.ts`.

How a pack gets into the page, and what it holds: [docs/base-pack.md](../../docs/base-pack.md).

## Reading the disk in the page

`web/src/disk/ota-source.ts` picks where the OTA comes from, `web/src/disk/resolver.ts` serves disk reads.

```ts
const ota = createOtaReader(recipe.ota);
const disk = createResolver(recipe, { ota, fetchBaseRange });
ota.subscribe(({ active, refused }) => {
  // active: { id, label, url, kind } or null; refused: [{ source, reason }]
});
await ota.useFile(file, file.name); // picked or dropped by the visitor
await disk.read(offset, length);
```

- Sources are tried in order with one 512-byte range request. A refusal lasts for the session and does not fail the read while another source is left. `retry()` clears refusals. The last source left is used without that request.
- Limits and new tries of a download: [docs/wasm.md](../../docs/wasm.md#files-that-do-not-come).
- For the manual route, link to `recipe.ota.sources[0].url` with a normal `<a>`: a download by navigation needs no CORS.
- Every chunk is checked against `ota.chunks`, whatever its source. A source that sends wrong bytes is dropped and named in `refused`.
- `useFile` rejects with a readable message if the size, the first or the last chunk is wrong, and leaves the current source in place. The file is read with `Blob.slice`, one 1 MiB chunk at a time.
- When no source is left, reads reject with `OtaUnavailableError`, which lists each source and its reason.

## Checks

```sh
bunx tsc --noEmit -p tools && bunx tsc --noEmit -p tests
bun test ./tests/image
(cd web && bun test src/disk && bun run typecheck)
```

`web/src/disk/ota-source.live.test.ts` reads two chunks from every live source and compares them with the recipes in `AD5M_RECIPES`. It needs the network and is not for CI.

Two tests of boot areas need `AD5M_OWN_AREA` and `AD5M_STOCK_AREA`, the output of `tools/bootchain/own/build.sh` and `tools/bootchain/build.sh`: every entry of the first is accepted, and of the second only the tuning record, which `bootarea.ts` writes for both.

One test builds the real image twice and compares SHA-256. It is skipped unless `AD5M_ROOTFS` and `AD5M_OTA` name existing inputs.
