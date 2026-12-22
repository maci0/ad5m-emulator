# The published base pack

Nothing is published yet. This list is for the owner's decision. The table is
from the root file system of 2026-12-23 (`rootfs.tar` `322824a5`, commit
`3128d2d`) and the boot area of `tools/bootchain/own` (`6772dca9`). Regenerate it with `tools/image/component_list.py` when that changes.

## Way into the page

1. `build_disk.py --boot-area` and `make_recipe.py --boot-area` build
   `recipe.json` and `base.pack` per firmware version.
2. `component_list.py --collect SRC` gathers the source archives and patches of
   the pack. `licence_data.py --collect SRC` adds those of QEMU, and without
   `--check` it writes the data of the licence page.
3. `bun tools/verify/packs.ts stage TAG OUT --sources SRC --public CLONE
   --commit COMMIT --built COMMIT --qemu WASM 5.2.0=DIR 5.1.9=DIR` puts the
   release files into `OUT`, with `published-packs.json`. See "Our own source".
4. By hand: create release `TAG` with these files, then commit
   `published-packs.json` to `web/src/disk/`.
5. The Pages workflow runs `packs.ts fetch dist`. It compares size and SHA-256
   with the list, refuses `local_only` recipes, and stops if the release lacks
   a source file. A pack needs the U-Boot archive of the licence page with the
   same SHA-256, and our own source. A `qemu*.wasm` in the site has to be the
   build pinned in the list, and needs every archive of the QEMU group and our
   own source. Then the file list is written and the scanner runs over the whole
   site.

`publishedFirmware()` in `web/src/disk/published.ts` gives the source picker its
`firmware` option. With an empty list the workflow adds nothing.

## Our own source

The release holds this repository as `ad5m-emulator-COMMIT.tar.gz`. `COMMIT` is
one of the public repository, since nobody else can find a local one. A public
commit is a snapshot, so `stage` compares contents: `qemu/`, `scripts/`, `wasm/`
and `tools/bootchain/` must have the same git tree there and in the local commit
that the binaries were built from (`--built`). It also stops if the commit is not
on the public `main`, or has a file of `tools/rootfs/patches/ad5m-decomp`, which
is held back until the owner decides. `--public` names a clone; `stage` does not
fetch, so update it first.

`tools/rootfs` is not compared. As long as its patches are held back, no public
commit has the complete build scripts of the pack.

## Sizes and time

| | 5.2.0 | 5.1.9 |
|---|---:|---:|
| Raw base data | 119,628,800 | 119,628,800 |
| `base.pack` | 44,219,753 | 44,219,387 |
| `recipe.json` | 77,035 | 77,035 |
| `recipe.json` with gzip | 28,497 | 28,461 |

`verify_recipe.py` finds no wrong sector in either, and the scanner passes both.

Measured with the previous state of the pack in Chromium 161 and Firefox 162,
with local files and a local server, three runs each, host load about 30:

- Package chosen until the disk is ready, all hashes checked: 0.8 to 1.2 s.
- Reading and checking the whole base pack: 2.9 to 6.9 s. The machine reads it
  in parts while it runs, so nobody waits for this at once.

The download of the 69 MB package comes on top and depends on the connection.

## Limits of GitHub

Read on 2026-12-23.

| Limit | Here | Source |
|---|---|---|
| "Each file included in a release must be under 2 GiB", up to 1000 files, no limit on total size or bandwidth | largest file 242 MB; 46 files, 785 MB without the WebAssembly file, which goes to the site | [About releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) |
| "GitHub blocks files larger than 100 MiB" in git, warning from 50 MiB | 42 MiB per pack would pass, but stay in the history for good | [Large files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github) |
| "Published GitHub Pages sites may be no larger than 1 GB" | 96 MB with both packs, without the WebAssembly file | [Pages limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits) |
| Soft limit of 100 GB per month | about 2,200 visitors who read a whole pack | same page |
| Deployment stops after 10 minutes | not measured with the packs | same page |

Range requests work on the live site: `Range: bytes=100-611` gave 206 and 512
bytes for a PNG. For HTML with `Accept-Encoding: gzip` the range counted the
compressed bytes. Browsers send `Accept-Encoding: identity` with a range, and
every chunk is checked by hash. A `.pack` file on Pages was not tested.

## What has to go with it

A reading of the licences, not legal advice.

- **Licence texts:** on the page `licences.html`, for the pack, for QEMU and for
  the page's own parts. The pack also has them under
  `/usr/share/licenses/COMPONENT/`. The build fails if a text, version or
  copyright line is missing, or if the site contains an unlisted package.
- **Credits** to FreeType, the Independent JPEG Group, OpenSSL, Eric Young and
  the University of California: on the same page.
- **Source of the pack:** the archives and patches of the components marked
  "complete source", in the same release: 17 archives, 465,460,546 bytes. Qt
  alone is 242 MB.
- **Build scripts of the pack:** `tools/rootfs` of this repository, Buildroot,
  and the files of `ad5m-decomp` listed below.

### Loader and U-Boot

The boot area is ours: `tools/bootchain/own` builds it from our loader and from
U-Boot, which is GPL-2.0. The source is `uboot-src.zip` (30,928,349 bytes,
`d4233e9c`) with `u-boot.patch`, `u-boot.config` and `ad5m.dts` in our own
source. The boot chain made from the stock parts is refused twice: no entry with
a licence question has its hash in `boot-area.tsv`, and the scanner finds 1,170
listed blocks in it. 11 blocks of our U-Boot, each in both copies, are in the
stock U-Boot too: clock and scaler tables and MMC messages from GPL-2.0 files.
`derive-open-blocks.ts` takes them from the pinned build.

**The archive holds binaries that must not be published.** They are not part of
our build:

| File in `uboot-src.zip` | What it is |
|---|---|
| `drivers/sunxi_flash/nand/*/libnand-sun*` (4 files) | Allwinner's NAND library, object code |
| `drivers/video/sunxi/disp2/hdmi/libhdmi_sun*` (2 files) | HDMI library, object code |
| `arch/arm/lib/soft_fp_from_gcc/soft_fp_from_gcc` | object code from libgcc |

It also has the files that our build leaves out for their unclear licence:
`lib/openssl`, `drivers/smc/smc_helps.S`, `cmd/sunxi_dma.c`. The scanner fails
the archive. Two builds, one without the seven binaries and one also without
those sources, gave the same `boot-area.bin` and `env.bin`. So an archive without
them is still the complete source. The licence page and the release check pin the
full archive until that is decided.

### QEMU in the browser

QEMU is GPL-2.0, and glib is linked into it statically. So the release that the
site points to needs the complete source of the WebAssembly file:

| Part | Where it comes from |
|---|---|
| QEMU 11.2.0, 183,816,732 bytes | `qemu-11.2.0.tar.xz` |
| libfdt, 205,556 bytes | `dtc-b6910bec1161.tar.gz`. The QEMU archive lacks it; the build clones this commit |
| glib 2.84.0, 5,613,328 bytes | `glib-2.84.0.tar.xz` |
| Our patches, devices and build scripts | `ad5m-emulator-COMMIT.tar.gz`, see "Our own source" |

zlib 1.3.2 and Emscripten 5.0.2 (with musl, compiler-rt and dlmalloc) do not ask
for source. Their archives, 36 MB, go along so that the build can be repeated.
The list of linked parts comes from the linker trace of `feat/wasm` on
2026-12-23. Its toolchain image is built without hash checks and takes the
Emscripten base image by tag, so the archives are the same versions, but not
proven to be the same bytes.

### Files needed from `ad5m-decomp`

Commit `d39b115e`. That repository has no licence file, and it holds
reconstructed vendor code, so it cannot go into the release as a whole. Nothing
was copied from it for this list; the patch in `tools/rootfs/patches`
(`feat/rootfs`) quotes some lines of the script as context. Its history names only the owner as author of these files.

A rebuild with `tools/rootfs/build.sh` needs two files for their content:

| File | What it does | Vendor code |
|---|---|---|
| `tools/build/build-stock-opt-libs.sh`, 970 lines | Downloads, configures and compiles tslib, OpenSSL 1.0.2d, curl, Boost, socket.io, x264, FFmpeg, mjpg-streamer and Qt for `/opt`. `tools/rootfs/patches` changes it | None. Facts taken from the vendor's binaries: library versions, install paths, compiler flags, sonames, and that the vendor renamed `sio` to `ssio` and `emit` to `io_emit` in socket.io. Its optional check reads `firmwareExe` if the file is there; our build has none |
| `br-external/configs/ad5m_stock_abi_defconfig`, 61 lines | Buildroot configuration: processor, compiler, package list. `stock_abi.fragment` overrides part of it | None. Facts: processor, C library type, serial port, and the host name `kunos`, which we override |

Buildroot reads eight more because the configuration sits in an external tree:

| File | What it does | Vendor code |
|---|---|---|
| `br-external/board/ad5m/stock/busybox.fragment`, 3 lines | Turns off yescrypt, which glibc 2.21 cannot build | None |
| `br-external/external.desc`, 2 lines | Name of the external tree | None |
| `br-external/external.mk`, 4 lines | Includes the package files; sets a C++ flag for a greenlet package that we do not build | None |
| `br-external/Config.in`, 4 lines | Lists the two packages below | None |
| `br-external/package/ad5m-tools/Config.in`, 18 lines | Menu entry of helper programs that we switch off | None; describes what the vendor's helpers do |
| `br-external/package/ad5m-tools/ad5m-tools.mk`, 38 lines | Build rule of the same, read but not run | None; names vendor paths |
| `br-external/package/ad5m-klipper/Config.in`, 15 lines | Menu entry of a Klipper package that we switch off | None |
| `br-external/package/ad5m-klipper/ad5m-klipper.mk`, 69 lines | Build rule of the same, read but not run | None |

Not needed: the overlay `rootfs-overlay/`, which has configuration derived from
the factory files, the device trees, the sources of the helper programs and the
greenlet patch. The build clones the repository, but reads none of them.

This is from reading the scripts and the ten files, not from a build with only
these ten.

Choices for the owner:

1. Put a licence on these ten files in `ad5m-decomp` and add them to the release.
2. Copy the first two and the BusyBox fragment into `tools/rootfs` under
   GPL-2.0-or-later. With our own Buildroot configuration the external tree, and
   so the other seven files, falls away. This is the smaller result and the
   release no longer refers to the other repository. It needs one new build to
   prove that the root file system stays the same.

### The C library

The pack has the binary from Linaro's toolchain `gcc-linaro-5.3.1-2016.05`. Its
source is the listed commit `a68cafa1`:

- The toolchain archive contains `gcc-linaro-5.3.1-2016.05-linux-manifest.txt`,
  Linaro's own record. It says `glibc_revision=a68cafa11c500d8a49a3014c43c5152859d037ae`,
  branch `linaro/2.21/master`, and gives the configure options.
- The source archive we offer carries the same commit id.
- `libc` and `libm` in the pack equal the toolchain's in every section that is
  loaded. Only symbols, debug data and the compiler comment are stripped.

What cannot be shown is that Linaro's record is true: nobody rebuilt the binary
from the commit. Building the library ourselves would close that, but it is not
needed to name the source.

### Open before anything is published

1. The owner's choice about the ten files above.
2. A long comparison run on the root file system is still going. A new
   `rootfs.tar` means new packs and a new list.
3. The WebAssembly file and the commit that built it have to be fixed, and a
   public commit with the same sources has to exist. `18b2777` differs in
   `qemu/`, `scripts/` and `tools/bootchain/`.
4. No file of this repository names a copyright holder. The licence page says
   "the authors of the ad5m-emulator repository"; the owner may want a name.
5. The U-Boot archive needs a version without the binaries listed above.

## Components

| Component | Version | Licence | Raw bytes in the pack | Source archive | Archive bytes | Asked for |
|---|---|---|---:|---|---:|---|
| python | 3.7.11 | Python-2.0; contains zlib 1.3.1 (Zlib), Expat (MIT), libmpdec (BSD-2-Clause) | 22,654,976 | [Python-3.7.11.tar.xz](https://www.python.org/ftp/python/3.7.11/Python-3.7.11.tar.xz) | 17,393,380 | licence text with copyright notices |
| numpy | 1.20.2 | BSD-3-Clause; contains lapack_lite (BSD-3-Clause), Random123, PCG64, SFC64, MT19937 (MIT, BSD-3-Clause), PocketFFT (BSD-3-Clause) | 14,065,664 | [numpy-1.20.2.zip](https://files.pythonhosted.org/packages/82/a8/1e0f86ae3f13f7ce260e9f782764c16559917f24382c74edfb52149897de/numpy-1.20.2.zip) | 7,756,879 | licence text with copyright notices |
| ffmpeg | 4.0.2 | GPL-2.0-or-later | 14,004,224 | [ffmpeg-4.0.2.tar.xz](https://ffmpeg.org/releases/ffmpeg-4.0.2.tar.xz) | 8,662,984 | licence text with copyright notices; complete source with patches and build scripts |
| eudev | 3.2.14 | GPL-2.0-or-later AND LGPL-2.1-or-later | 11,280,384 | [eudev-3.2.14.tar.gz](https://github.com/eudev-project/eudev/releases/download/v3.2.14/eudev-3.2.14.tar.gz) | 2,188,254 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| qt | 4.8.6 | LGPL-2.1-only; contains FreeType (FTL), libjpeg (IJG), libpng (Libpng), zlib (Zlib), HarfBuzz (MIT), SHA-1 and MD5 (public domain) | 10,997,760 | [qt-everywhere-opensource-src-4.8.6.tar.gz](https://download.qt.io/archive/qt/4.8/4.8.6/qt-everywhere-opensource-src-4.8.6.tar.gz) | 241,623,667 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file); credit to the FreeType project in the documentation; credit to the Independent JPEG Group in the documentation |
| tzdata | 2026e | public-domain | 5,029,888 | [tzdata2026e.tar.gz](https://www.iana.org/time-zones/repository/releases/tzdata2026e.tar.gz) | 481,989 | nothing |
| wqy-microhei | 0.2.0-beta | Apache-2.0 OR GPL-3.0-only WITH Font-exception-2.0 | 4,997,120 | [wqy-microhei-0.2.0-beta.tar.gz](https://downloads.sourceforge.net/project/wqy/wqy-microhei/0.2.0-beta/wqy-microhei-0.2.0-beta.tar.gz) | 2,418,536 | licence text with copyright notices; NOTICE file if there is one; note of changes |
| libopenssl | 3.6.5 | Apache-2.0 | 4,587,520 | [openssl-3.6.5.tar.gz](https://github.com/openssl/openssl/releases/download/openssl-3.6.5/openssl-3.6.5.tar.gz) | 55,078,161 | licence text with copyright notices; NOTICE file if there is one; note of changes |
| klipper | 0.11.0 | GPL-3.0-or-later | 3,235,840 | [klipper-e02b72560206.tar.gz](https://github.com/Klipper3d/klipper/archive/e02b725602067a2cd098a62be9a4bb10fc74a9bd.tar.gz) | 20,034,555 | licence text with copyright notices; complete source with patches and build scripts |
| openssl-1.0.2d | 1.0.2d | OpenSSL | 2,162,688 | [openssl-1.0.2d.tar.gz](https://www.openssl.org/source/old/1.0.2/openssl-1.0.2d.tar.gz) | 5,295,447 | licence text with copyright notices; acknowledgement in advertising that names its features |
| wpa_supplicant | 2.12 | BSD-3-Clause | 1,994,752 | [wpa_supplicant-2.12.tar.gz](http://w1.fi/releases/wpa_supplicant-2.12.tar.gz) | 4,247,413 | licence text with copyright notices |
| glibc | 2.21-a68cafa1 | LGPL-2.1-or-later AND GPL-2.0-or-later | 1,843,200 | [glibc-a68cafa11c50.tar.gz](https://github.com/bminor/glibc/archive/a68cafa11c500d8a49a3014c43c5152859d037ae.tar.gz) | 25,650,457 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| openssl-1.1.1w | 1.1.1w | OpenSSL | 1,835,008 | [openssl-1.1.1w.tar.gz](https://www.openssl.org/source/old/1.1.1/openssl-1.1.1w.tar.gz) | 9,893,384 | licence text with copyright notices; acknowledgement in advertising that names its features |
| e2fsprogs | 1.47.4 | GPL-2.0-only AND MIT-advertising | 1,241,088 | [e2fsprogs-1.47.4.tar.xz](https://cdn.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.4/e2fsprogs-1.47.4.tar.xz) | 7,337,236 | licence text with copyright notices; complete source with patches and build scripts; acknowledgement in advertising that names its features |
| pycparser | 2.21 | BSD-3-Clause | 1,130,496 | [pycparser-2.21.tar.gz](https://files.pythonhosted.org/packages/5e/0b/95d387f5f4433cb0f53ff7ad859bd2c6051051cebbb564f139a999ab46de/pycparser-2.21.tar.gz) | 170,877 | licence text with copyright notices |
| hostapd | 2.12 | BSD-3-Clause | 1,040,384 | [hostapd-2.12.tar.gz](http://w1.fi/releases/hostapd-2.12.tar.gz) | 3,037,984 | licence text with copyright notices |
| jinja2 | 3.1.2 | BSD-3-Clause | 1,032,192 | [Jinja2-3.1.2.tar.gz](https://files.pythonhosted.org/packages/7a/ff/75c28576a1d900e87eb6335b063fab47a8ef3c8b4d88524c4bf78f670cce/Jinja2-3.1.2.tar.gz) | 268,239 | licence text with copyright notices |
| busybox | 1.38.0 | GPL-2.0-only AND bzip2-1.0.6 | 954,368 | [busybox-1.38.0.tar.bz2](https://www.busybox.net/downloads/busybox-1.38.0.tar.bz2) | 2,695,723 | licence text with copyright notices; complete source with patches and build scripts |
| libnl | 3.12.0 | LGPL-2.1-or-later | 872,448 | [libnl-3.12.0.tar.gz](https://github.com/thom311/libnl/releases/download/libnl3_12_0/libnl-3.12.0.tar.gz) | 1,191,546 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| gcc-runtime | 4.9-2017.01 | GPL-3.0-or-later WITH GCC-exception-3.1 | 815,104 | [gcc-linaro-4.9-2017.01-0b32d70b.tar.gz](https://github.com/gcc-mirror/gcc/archive/0b32d70b0a0eb5954e6b925d2b96f68ad7e930cf.tar.gz) | 105,886,705 | licence text with copyright notices; complete source with patches and build scripts |
| cffi | 1.15.1 | MIT | 806,912 | [cffi-1.15.1.tar.gz](https://files.pythonhosted.org/packages/2b/a8/050ab4f0c3d4c1b8aaa805f70e26e84d0e27004907c5b8ecc1d31815f92a/cffi-1.15.1.tar.gz) | 508,501 | licence text with copyright notices |
| u-boot | 2018.05-fc662c13f3fd | GPL-2.0-only; contains files under GPL-2.0-or-later, LGPL code of uClibc and XySSL (LGPL-2.1-or-later, LGPL-2.1-only), include/bcd.h (LGPL-2.0-or-later), zlib (Zlib), xyzModem and CRC-16 of eCos (eCos-2.0), IP checksum of FreeBSD, headers of Android, OP-TEE and libfdt (BSD-2-Clause), include/elf.h (BSD-3-Clause), include/bzlib.h (bzip2-1.0.6), include/miiphy.h (GPL-2.0-only OR IBM-pibs), SLRE (Beerware), LZMA decoder and malloc interface (public domain) | 745,472 | [uboot-src.zip](https://codeload.github.com/CamelShoko/longan-t113-u-boot-2018/zip/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576) | 30,928,349 | licence text with copyright notices; complete source with patches and build scripts |
| socketio | 1.6.1 | MIT; contains websocketpp (BSD-3-Clause), rapidjson (MIT), Boost.Asio (BSL-1.0) | 704,512 | [socket.io-client-cpp-1.6.1.tar.gz](https://github.com/socketio/socket.io-client-cpp/archive/refs/tags/1.6.1.tar.gz) | 72,627 | licence text with copyright notices |
| pyserial | 3.5 | BSD-3-Clause | 684,032 | [pyserial-3.5.tar.gz](https://files.pythonhosted.org/packages/1e/7d/ae3f0a63f41e4d2f6cb66a5b57197850f919f59e558159a4dd3a818f5082/pyserial-3.5.tar.gz) | 159,125 | licence text with copyright notices |
| x264 | 20170101-2245-stable | GPL-2.0-or-later | 606,208 | [x264-snapshot-20170101-2245-stable.tar.bz2](https://download.videolan.org/pub/videolan/x264/snapshots/x264-snapshot-20170101-2245-stable.tar.bz2) | 733,605 | licence text with copyright notices; complete source with patches and build scripts |
| ca-certificates | 20260816+nmu1 | GPL-2.0-or-later AND MPL-2.0 | 512,000 | [ca-certificates_20260816+nmu1.tar.xz](https://snapshot.debian.org/archive/debian/20261020T202723Z/pool/main/c/ca-certificates/ca-certificates_20260816+nmu1.tar.xz) | 271,776 | licence text with copyright notices; complete source with patches and build scripts |
| util-linux | 2.41.5 | GPL-2.0-or-later AND BSD-4-Clause AND LGPL-2.1-or-later AND BSD-3-Clause AND BSD-2-Clause AND ISC AND MIT | 499,712 | [util-linux-2.41.5.tar.xz](https://cdn.kernel.org/pub/linux/utils/util-linux/v2.41/util-linux-2.41.5.tar.xz) | 9,474,992 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file); acknowledgement in advertising that names its features |
| greenlet | 1.1.2 | MIT AND Python-2.0 | 368,640 | [greenlet-1.1.2.tar.gz](https://files.pythonhosted.org/packages/0c/10/754e21b5bea89d0e73f99d60c83754df7cc64db74f47d98ab187669ce341/greenlet-1.1.2.tar.gz) | 91,224 | licence text with copyright notices |
| curl | 7.55.1 | curl | 356,352 | [curl-7.55.1.tar.gz](https://curl.se/download/curl-7.55.1.tar.gz) | 3,736,406 | licence text with copyright notices |
| tslib | 1.12 | LGPL-2.1-or-later | 311,296 | [tslib-1.12.tar.xz](https://github.com/libts/tslib/releases/download/1.12/tslib-1.12.tar.xz) | 329,120 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| buildroot | 2026.08.2 | GPL-2.0-or-later | 282,624 | [buildroot-2026.08.2.tar.gz](https://gitlab.com/buildroot.org/buildroot/-/archive/2026.08.2/buildroot-2026.08.2.tar.gz) | 7,296,091 | licence text with copyright notices; complete source with patches and build scripts |
| mjpg-streamer | 310b29f4a94c | GPL-2.0-only | 122,880 | [mjpg-streamer-310b29f4a94c.tar.gz](https://github.com/jacksonliam/mjpg-streamer/archive/310b29f4a94c46652b20c4b7b6e5cf24e532af39.tar.gz) | 711,738 | licence text with copyright notices; complete source with patches and build scripts |
| kmod | 34.2 | LGPL-2.1-or-later | 110,592 | [kmod-34.2.tar.xz](https://cdn.kernel.org/pub/linux/utils/kernel/kmod/kmod-34.2.tar.xz) | 443,748 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| tinyalsa | 2.0.0 | BSD-3-Clause | 98,304 | [tinyalsa-2.0.0.tar.gz](https://github.com/tinyalsa/tinyalsa/archive/v2.0.0/tinyalsa-2.0.0.tar.gz) | 97,553 | licence text with copyright notices |
| boost | 1.58.0 | BSL-1.0 | 86,016 | [boost_1_58_0.tar.bz2](https://archives.boost.io/release/1.58.0/source/boost_1_58_0.tar.bz2) | 70,394,057 | licence text with copyright notices |
| libzlib | 1.4 | Zlib | 86,016 | [zlib-1.4.tar.xz](https://www.zlib.net/zlib-1.4.tar.xz) | 1,320,316 | nothing |
| markupsafe | 2.1.2 | BSD-3-Clause | 73,728 | [MarkupSafe-2.1.2.tar.gz](https://files.pythonhosted.org/packages/95/7e/68018b70268fb4a2a605e2be44ab7b4dd7ce7808adae6c5ef32e34f4b55a/MarkupSafe-2.1.2.tar.gz) | 19,080 | licence text with copyright notices |
| ad5m-emulator | in-tree | GPL-2.0-or-later | 61,440 | this repository | | licence text with copyright notices; complete source with patches and build scripts |
| libffi | 3.4.4 | MIT | 45,056 | [libffi-3.4.4.tar.gz](https://github.com/libffi/libffi/releases/download/v3.4.4/libffi-3.4.4.tar.gz) | 1,362,394 | licence text with copyright notices |
| ad5m-loader | in-tree | GPL-2.0-or-later | 20,480 | this repository | | licence text with copyright notices; complete source with patches and build scripts |
| websocketpp | ac5d7ea5af97 | BSD-3-Clause | 8,192 | [websocketpp-ac5d7ea5af97.tar.gz](https://github.com/zaphoyd/websocketpp/archive/ac5d7ea5af9734de965688b54a7860259887b537.tar.gz) | 643,415 | licence text with copyright notices |
| rapidjson | a36110e11874 | MIT | 4,096 | [rapidjson-a36110e11874.tar.gz](https://github.com/Tencent/rapidjson/archive/a36110e11874bcf35af854940e0ce910c19a8b49.tar.gz) | 583,149 | licence text with copyright notices |
| zlib | 1.3.1 | Zlib | 4,096 | [zlib-1.3.1.tar.gz](https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz) | 1,512,791 | nothing |
| ext4 and FAT32 structures | | generated | 7,229,952 | this repository | | nothing |
| partition tables, environment, identity files | | generated | 25,088 | this repository | | nothing |

Source archives to offer: 17 files, 465,460,546 bytes; not downloaded or without SHA-256: none.
