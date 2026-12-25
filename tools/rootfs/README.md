# tools/rootfs

Builds `rootfs.tar`, the open part of the AD5M Pro root filesystem (`p6`). It holds no FlashForge, NetEase or Allwinner file. The visitor's browser adds those from the official OTA.

```sh
tools/rootfs/build.sh ~/.cache/ad5m-emulator/rootfs-build
```

Needs Docker, git, curl and about 12 GB. `JOBS` and `CPUS` limit the load. Results in `WORKDIR/rootfs/`:

| File | Content |
|---|---|
| `rootfs.tar` | root:root, sorted, fixed times |
| `rootfs-manifest.tsv` | one row with SHA-256 per file, for `make-recipe.ts --manifest` |
| `files.json` | component and hash per file, for `check.ts` |

## Sources

- `sources.tsv`: every archive with version, licence, SHA-256 and URL.
- `build.sh`: commit of Buildroot, which downloads the archives of its packages itself.
- `stage-opt.sh`: builds `/opt` except Python and Klipper. `stage-python.sh` builds those.
- `stage-base.sh`: builds the C library and bash.
- `buildroot_defconfig`, `busybox.fragment`: configuration of the system part. `buildroot.mk` limits four of Buildroot's packages to one program each.
- `patches/`: changes to Klipper, BusyBox and Qt, with reasons.
- `overlay/`: our own configuration files.
- `manifest.tsv`: path globs with component, version, licence and source. The build fails on a file without a row and on a row without a file.
- `components.json`: archive hashes, bundled code, licence texts and patches per component. GPL and LGPL components need their source offered; this is the list to link or host.
- `make-manifest.ts`: rewrites the last two after a version or package change. It reads the tree that `compose.ts --list-only` leaves.
- `vendor-blocks.tsv`: files that share 4 KiB blocks with vendor packages, because both contain the same open-source code. Input for the allowlist of the leak scanner.

Licence texts are installed in `/usr/share/licenses/COMPONENT/`.

## Decisions

- Two compilers: Buildroot packages, the C library and bash use Linaro GCC 5.3.1, `/opt` uses 4.9.4. The shipped `libgcc_s` and `libstdc++` are those of 4.9.4, because its source is a public tag and that of the 5.3.1 release is offline.
- The C library is glibc 2.25 like the factory's, built by `stage-base.sh` from commit `a0408ec5`, the end of the stable branch. The toolchain's 2.21 is only used to build: programs made for it run on 2.25, and Forge-X needs 2.25. The factory has the binary of Linaro's GCC 7.3-2018.05 toolchain; both export the same symbols. The 2.25 release itself resolves `system` and `longjmp` in libpthread with IFUNC, which can run before relocation; the branch has the fix.
- `/bin/bash` is for add-ons, `/bin/sh` stays BusyBox (the factory has bash for both). It has its own readline and termcap built in: Buildroot's package would also link `wpa_cli` with readline, which is GPL-3.0-or-later.
- `/usr/bin/python3`, `/usr/bin/python` and `/usr/lib/python3.7/site-packages` are for add-ons too. Forge-X copies modules there.
- `opt/klipper/start.sh` starts klippy in the background and returns. firmwareExe calls it with `&` and does not care, the boot script of Forge-X waits for it.
- `/opt/qt-4.8.6/lib/fonts/code2000.ttf` is a link to WenQuanYi Micro Hei. The factory file of that name is Microsoft YaHei. Arabic has no glyphs in WenQuanYi. The font maps ℃ and ℉ to empty glyphs, so `compose.ts` builds both from its degree sign and letters; the shipped file differs from upstream in these two.
- No `printer.cfg`, `printer.base.cfg` or `cacert.pem`: firmwareExe restores them from its own resources when they are missing.
- `opt/config/Adventurer5M.json` is ours. It marks the first-run guide as done (`general.guide`), selects English and switches the camera off (`cameraInfo.cameraStatus`). firmwareExe adds its defaults for all other keys. Without the file it opens the guide and shows "Open camera error.", since its default for the camera is on. The file has exactly the bytes that `patchPrinterConfig()` in `tools/image/build-disk.ts` writes; otherwise `make-recipe.ts` refuses it as unknown. A change of the neutral values there needs the same change here.
- udevd exits on the stock kernel, which has no inotify; the factory system behaves the same. devtmpfs creates the device nodes, and firmwareExe listens for kernel uevents of USB sticks and mounts them itself.
- Klipper is v0.11.0 with two changes, `patches/klipper/0001-move-like-the-factory.patch`: the lookahead time and the driver checks, as in the factory's Klipper, because both change how the machine moves. The other changes of the factory are listed in [Factory Klipper](#factory-klipper). firmwareExe replaces `virtual_sdcard.py` at every start, so the `.pyc` files are checked by source hash.
- `c_helper.so` is the only part of `/opt` built with `-mfloat-abi=softfp`; the default of the 4.9.4 compiler is soft float. The factory uses the VFP unit in the same place. With soft float klippy needed up to 0.57 s of CPU time for one planning step, and the first print stopped with "Timer too close". The build stops if the library has no VFP code.
- `/usr/lib/libpython3.7m.so.1.0` is a link to the one in `/opt`. The factory has a second libpython there, so `python3.7` starts in a shell without `LD_LIBRARY_PATH`.
- BusyBox is 1.38.0 with one change, `patches/busybox/0001-touch-carry-seconds-over.patch`. firmwareExe orders its file lists by modification time and counts the seconds of `touch -d 202001010101.N` up without a carry. The factory's 1.29.3 carries them over; 1.38.0 refuses everything above 60, so from the 60th call on a file would no longer move to the top. No other call of the stock software gives a different result with 1.38.0. `check.ts runs` tests the times.
- The root password is empty (`BR2_TARGET_GENERIC_ROOT_PASSWD=""`). The OTA contains an `/etc/shadow` with the vendor's password; an image that installs it has that password instead.
- `sqlite3` and `ss` are there because the factory has them and Forge-X uses them, see [Commands of add-ons](#commands-of-add-ons). `lsblk` is there although the factory has none, see the same place.
- BusyBox applets that the factory's 1.29.3 lacks are off, so that a script finds the same commands as on a printer. `seedrng` is the exception: our start runs it.
- `/etc/init.d/S00seed` gives the kernel the random seed of this one disk, see [base-pack.md](../../docs/base-pack.md#random-seed).
- `/init` is a link to BusyBox: the stock U-Boot environment passes `init=/init`.
- `opt/tslib-1.12/etc/pointercal` is computed for the emulated panel, not taken from a printer. `t113-tpadc.c` delivers about 270 (left) to 3690 (right) and 3410 (top) to 630 (bottom), the means of the corner values. tslib computes `x = (a0 X + a1 Y + a2) / a6` and `y = (a3 X + a4 Y + a5) / a6`, so with a6 = 65536:
  - `a0 = 65536 * 799 / (3690 - 270) = 15311`, `a2 = -a0 * 270`, `a1 = 0`
  - `a4 = 65536 * 479 / (630 - 3410) = -11292`, `a5 = -a4 * 3410`, `a3 = 0`

  The products use the unrounded factors. The model also has a small skew that this leaves out: at most 9 pixels in x and 14 in y. firmwareExe has no calibration of its own, neither 5.1.9 nor 5.2.0, and tslib without the file uses raw values.
- `opt/tslib-1.12/etc/ts.conf` enables `pthres`. tslib reports a release at 0,0, and without this filter no button of the UI reacts.
- Qt has one change, `patches/qt/0001-premultiplied-screen.patch`: a screen with 8 alpha bits has a premultiplied format, so Qt paints in place instead of converting every line twice. In the browser a print needs 7 to 10 % fewer cycles (docs/wasm.md). The pixels are the same. RGB32 saves 1 to 3 % more but leaves the fourth byte undefined, and the display engine reads it. Qt's NEON code saves another 1 to 3 %, but its blending rounds differently, so it stays off, as in the factory build.
- Qt is built without a mouse cursor (`-no-feature-CURSOR`) and with the generic depth, like the factory build: the exported symbols of QtCore, QtGui and QtNetwork are the same.
- No `/etc/hostapd.conf`: firmwareExe writes and reads `/etc/rtl_hostapd_2G.conf` only.
- `/dev/console` and `/dev/null` are in the tar, because the kernel does not mount devtmpfs itself.

## Commands of add-ons

Every external command in the scripts and programs of Forge-X 1.4.2 that run on the base system, and of the stock software, was compared with this system: present, options known, same output where it is read. `tests/usb/commands.test.ts` runs the forms that matter.

**`lsblk` is a deliberate difference from the printer.** Forge-X's `.shell/boot/usb_storage.sh` asks `lsblk -dnro FSTYPE DEVICE` for the file system of a stick and refuses the stick if the answer is empty. Neither the factory system nor Forge-X brings an `lsblk`, so its display should see no stick on a printer either. This is an error of Forge-X. We add the program of util-linux 2.41.5, whose archive and licence texts are here already for libblkid.

- Shown: the program is absent on a printer with Forge-X 1.4.1 and in the factory image, the script of 1.4.2 has no other way, and in the emulator it finds no stick when `lsblk` is absent or is BusyBox's.
- Not shown: nobody has tried a stick with Forge-X 1.4.2 on a printer.
- BusyBox's `blkid` could answer too, but only with an option that changes its output from the factory's.
- It is built without udev. With udev it reports the type that udev stored, and udev stores none here.

| Added | Used by | Without it |
|---|---|---|
| `lsblk` | `usb_storage.sh`, `zusb_mount.sh`, `zusb.sh` | No stick on the display |
| `sqlite3` | `migrate_db.sh`, at every start | Moonraker starts one time more, and its database is never migrated |
| `ss` | `zchanges.sh` | A taken port 8080 is not noticed |
| `fw_printenv`, `fw_setenv` | Hardware tuning (`t113-profilectl`) | No CPU or eMMC setting can be tried |

`fw_printenv` reads both environments of U-Boot, p2 and p3. Forge-X names `/opt/uboot/fw_env.config`, the program itself `/etc/fw_env.config`, a link to the first. Whether the factory has the two files at these places is not checked.

`sqlite3` takes `"text"` as a string, as it did before 3.41: six of the nine migrations of Forge-X write strings that way.

Left as they are:

| Command | Reason |
|---|---|
| `xxd -u` in `boot_mcu.sh` | BusyBox has no `-u`. Only a line in the log |
| `xz --robot --list` in `install-image.sh` | BusyBox lacks it; the script then unpacks and counts |
| `v4l2-ctl` in `boot.sh` | The factory has it. It should switch the camera on at the first start, but Forge-X appends `camera=1` to a file without a final newline, so the setting is lost and the camera stays off with or without the program |
| `iw` in the network scripts | Power saving of Wi-Fi; the emulator has no Wi-Fi |
| `gdb`, `curl` | Come from Entware in `/opt/bin` and from the stock software in `/opt/cloud` |
| `fsck.vfat` | The factory has none |
| `telnetd`, `tc` | In the factory image; neither Forge-X nor the stock software calls them |
| `chsh`, `useradd`, `docker` | In scripts for another computer |

Forge-X mounts FAT and ext2, ext3 and ext4. It refuses exFAT itself.

## Factory Klipper

The factory's `/opt/klipper` compared with the v0.11.0 archive (`e02b72560206`). The controller source in `src/` and the C source of the helper are unchanged.

| File in `klippy/` | Change | Effect | In our build |
|---|---|---|---|
| `toolhead.py` | `LOOKAHEAD_FLUSH_TIME` is 0.5 s instead of 0.25 s | The queue collects about twice the move time before it plans speeds and hands the moves on | Yes, own patch |
| `extras/tmc.py` | The driver checks are not started when a motor is enabled | No read of `DRV_STATUS` and `GSTAT` at enable and once a second, so a driver error does not stop the printer, `drv_status` stays empty, and a driver reset does not renew the phase offset. Without the change Klipper waits for the end of all moves when a driver is enabled for the first time after power on. For the extruder that is inside the purge line of the first print, a stop of about 0.43 s | Yes, own patch |
| `queuelogger.py` | The log rotates every 4 hours with 6 old files, instead of at midnight with 5 | Shorter logs | No |
| `chelper/__init__.py` | The C helper is never compiled | The shipped `c_helper.so` is used even if the source is newer | No |
| `extras/virtual_sdcard.py` | Accepts `.gx`, opens the name exactly as given, ignores bytes that are not UTF-8 | Needed to print the vendor's `.gx` files. firmwareExe writes this file at every start, so it is in effect here as well | No, firmwareExe writes it |

`check.ts klippy` tests that both changes are in the tree.

## Checks

```sh
bun tools/rootfs/check.ts lay libs commands paths runs klippy hashes strings blocks \
    --out WORKDIR/rootfs --src WORKDIR/src-dl \
    --src WORKDIR/br-out/legal-info/sources \
    --src WORKDIR/vendor/buildroot/system \
    --src WORKDIR/vendor/buildroot/package \
    --ota Adventurer5MPro-5.1.9.tgz --ota Adventurer5MPro-5.2.0.tgz \
    --dump FACTORY_ROOTFS --scanner tools/verify/scan-artifact.ts
```

Run `lay` first; the other steps can run in parallel. Needs qemu-user (`qemu-arm-static`), bubblewrap, readelf, ast-grep and Bun. `paths` looks up `init=` of the U-Boot environments (the one of `tools/image` and each text file given with `--env`) and every absolute path in the OTA programs. `--dump` is optional; `paths` and `hashes` compare with it. `WORKDIR/rootfs/laid/` then holds vendor files and must not be published. `tests/font.cpp` checks that Qt loads the font.
