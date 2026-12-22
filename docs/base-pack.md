# The published base pack

Nothing is published yet. This list is for the owner's decision. The table is
from a working state of the root file system of 2026-12-23 (`rootfs.tar`
`b95c5fdf`), not its final one. Regenerate it with
`tools/image/component_list.py` when the final tar exists.

## Way into the page

1. `make_recipe.py` builds `recipe.json` and `base.pack` per firmware version.
2. `component_list.py --collect SRC` gathers the source archives and patches.
3. `bun tools/verify/packs.ts stage TAG OUT --sources SRC 5.2.0=DIR 5.1.9=DIR`
   puts the release files into `OUT`, with `published-packs.json`.
4. By hand: create release `TAG` with these files, then commit
   `published-packs.json` to `web/src/disk/`.
5. The Pages workflow runs `packs.ts fetch dist`. It compares size and SHA-256
   with the list, refuses `local_only` recipes, and stops if the release lacks
   a source file. Then the file list is written and the scanner runs over the
   whole site.

`publishedFirmware()` in `web/src/disk/published.ts` gives the source picker its
`firmware` option. With an empty list the workflow adds nothing. A boot area in
the pack changes neither the recipe format nor these steps.

## Sizes and time

| | 5.2.0 | 5.1.9 |
|---|---:|---:|
| Raw base data | 119,022,592 | 119,022,592 |
| `base.pack` | 43,859,378 | 43,859,650 |
| `recipe.json` | 76,304 | 76,304 |
| `recipe.json` with gzip | 28,401 | 28,414 |

Measured in Chromium 161 and Firefox 162 with local files and a local server,
three runs each, host load about 30:

- Package chosen until the disk is ready, all hashes checked: 0.8 to 1.2 s.
- Reading and checking the whole base pack: 2.9 to 6.9 s. The machine reads it
  in parts while it runs, so nobody waits for this at once.

The download of the 69 MB package comes on top and depends on the connection.

## Limits of GitHub

Read on 2026-12-23.

| Limit | Here | Source |
|---|---|---|
| "Each file included in a release must be under 2 GiB", up to 1000 files, no limit on total size or bandwidth | largest file 242 MB; 38 files, 515 MB | [About releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) |
| "GitHub blocks files larger than 100 MiB" in git, warning from 50 MiB | 42 MiB per pack would pass, but stay in the history for good | [Large files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github) |
| "Published GitHub Pages sites may be no larger than 1 GB" | 94 MB with both packs | [Pages limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits) |
| Soft limit of 100 GB per month | about 2,200 visitors who read a whole pack | same page |
| Deployment stops after 10 minutes | not measured with the packs | same page |

Range requests work on the live site: `Range: bytes=100-611` gave 206 and 512
bytes for a PNG. For HTML with `Accept-Encoding: gzip` the range counted the
compressed bytes. Browsers send `Accept-Encoding: identity` with a range, and
every chunk is checked by hash. A `.pack` file on Pages was not tested.

## What has to go with it

A reading of the licences, not legal advice.

- **Licence texts:** in the pack under `/usr/share/licenses/COMPONENT/`. A
  visitor does not see them there, so the page should link a copy.
- **Source:** the archives and patches of the components marked "complete
  source", in the same release. This is 427 MB; Qt alone is 242 MB.
- **Build scripts:** `tools/rootfs` of this repository, Buildroot, and the
  scripts of `ad5m-decomp` at `d39b115e`.

Open before anything is published:

1. `ad5m-decomp` has no licence file. Its build scripts belong to the source we
   have to offer. They need a licence, or a copy in this repository. The whole
   repository should not go into the release: it holds reconstructed vendor
   code.
2. The Buildroot archive was not downloaded, and `components.json` has no
   SHA-256 for it.
3. The C library is the binary from Linaro's toolchain. That the listed source
   commit is its complete source rests on the work in `tools/rootfs`; it was not
   checked again here.
4. The page needs a line that credits FreeType and the Independent JPEG Group.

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
| hostapd | 2.12 | BSD-3-Clause | 1,196,032 | [hostapd-2.12.tar.gz](http://w1.fi/releases/hostapd-2.12.tar.gz) | 3,037,984 | licence text with copyright notices |
| pycparser | 2.21 | BSD-3-Clause | 1,130,496 | [pycparser-2.21.tar.gz](https://files.pythonhosted.org/packages/5e/0b/95d387f5f4433cb0f53ff7ad859bd2c6051051cebbb564f139a999ab46de/pycparser-2.21.tar.gz) | 170,877 | licence text with copyright notices |
| jinja2 | 3.1.2 | BSD-3-Clause | 1,032,192 | [Jinja2-3.1.2.tar.gz](https://files.pythonhosted.org/packages/7a/ff/75c28576a1d900e87eb6335b063fab47a8ef3c8b4d88524c4bf78f670cce/Jinja2-3.1.2.tar.gz) | 268,239 | licence text with copyright notices |
| busybox | 1.38.0 | GPL-2.0-only AND bzip2-1.0.6 | 954,368 | [busybox-1.38.0.tar.bz2](https://www.busybox.net/downloads/busybox-1.38.0.tar.bz2) | 2,695,723 | licence text with copyright notices; complete source with patches and build scripts |
| libnl | 3.12.0 | LGPL-2.1-or-later | 872,448 | [libnl-3.12.0.tar.gz](https://github.com/thom311/libnl/releases/download/libnl3_12_0/libnl-3.12.0.tar.gz) | 1,191,546 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| gcc-runtime | 4.9-2017.01 | GPL-3.0-or-later WITH GCC-exception-3.1 | 815,104 | [gcc-linaro-4.9-2017.01-0b32d70b.tar.gz](https://github.com/gcc-mirror/gcc/archive/0b32d70b0a0eb5954e6b925d2b96f68ad7e930cf.tar.gz) | 105,886,705 | licence text with copyright notices; complete source with patches and build scripts |
| cffi | 1.15.1 | MIT | 806,912 | [cffi-1.15.1.tar.gz](https://files.pythonhosted.org/packages/2b/a8/050ab4f0c3d4c1b8aaa805f70e26e84d0e27004907c5b8ecc1d31815f92a/cffi-1.15.1.tar.gz) | 508,501 | licence text with copyright notices |
| socketio | 1.6.1 | MIT; contains websocketpp (BSD-3-Clause), rapidjson (MIT), Boost.Asio (BSL-1.0) | 704,512 | [socket.io-client-cpp-1.6.1.tar.gz](https://github.com/socketio/socket.io-client-cpp/archive/refs/tags/1.6.1.tar.gz) | 72,627 | licence text with copyright notices |
| pyserial | 3.5 | BSD-3-Clause | 684,032 | [pyserial-3.5.tar.gz](https://files.pythonhosted.org/packages/1e/7d/ae3f0a63f41e4d2f6cb66a5b57197850f919f59e558159a4dd3a818f5082/pyserial-3.5.tar.gz) | 159,125 | licence text with copyright notices |
| x264 | 20170101-2245-stable | GPL-2.0-or-later | 606,208 | [x264-snapshot-20170101-2245-stable.tar.bz2](https://download.videolan.org/pub/videolan/x264/snapshots/x264-snapshot-20170101-2245-stable.tar.bz2) | 733,605 | licence text with copyright notices; complete source with patches and build scripts |
| ca-certificates | 20260816+nmu1 | GPL-2.0-or-later AND MPL-2.0 | 512,000 | [ca-certificates_20260816+nmu1.tar.xz](https://snapshot.debian.org/archive/debian/20261020T202723Z/pool/main/c/ca-certificates/ca-certificates_20260816+nmu1.tar.xz) | 271,776 | licence text with copyright notices; complete source with patches and build scripts |
| util-linux | 2.41.5 | GPL-2.0-or-later AND BSD-4-Clause AND LGPL-2.1-or-later AND BSD-3-Clause AND BSD-2-Clause AND ISC AND MIT | 499,712 | [util-linux-2.41.5.tar.xz](https://cdn.kernel.org/pub/linux/utils/util-linux/v2.41/util-linux-2.41.5.tar.xz) | 9,474,992 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file); acknowledgement in advertising that names its features |
| greenlet | 1.1.2 | MIT AND Python-2.0 | 368,640 | [greenlet-1.1.2.tar.gz](https://files.pythonhosted.org/packages/0c/10/754e21b5bea89d0e73f99d60c83754df7cc64db74f47d98ab187669ce341/greenlet-1.1.2.tar.gz) | 91,224 | licence text with copyright notices |
| curl | 7.55.1 | curl | 356,352 | [curl-7.55.1.tar.gz](https://curl.se/download/curl-7.55.1.tar.gz) | 3,736,406 | licence text with copyright notices |
| tslib | 1.12 | LGPL-2.1-or-later | 311,296 | [tslib-1.12.tar.xz](https://github.com/libts/tslib/releases/download/1.12/tslib-1.12.tar.xz) | 329,120 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| buildroot | 2026.08.2 | GPL-2.0-or-later | 282,624 | [buildroot-2026.08.2.tar.gz](https://gitlab.com/buildroot.org/buildroot/-/archive/2026.08.2/buildroot-2026.08.2.tar.gz) | not downloaded | licence text with copyright notices; complete source with patches and build scripts |
| mjpg-streamer | 310b29f4a94c | GPL-2.0-only | 122,880 | [mjpg-streamer-310b29f4a94c.tar.gz](https://github.com/jacksonliam/mjpg-streamer/archive/310b29f4a94c46652b20c4b7b6e5cf24e532af39.tar.gz) | 711,738 | licence text with copyright notices; complete source with patches and build scripts |
| kmod | 34.2 | LGPL-2.1-or-later | 110,592 | [kmod-34.2.tar.xz](https://cdn.kernel.org/pub/linux/utils/kernel/kmod/kmod-34.2.tar.xz) | 443,748 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| tinyalsa | 2.0.0 | BSD-3-Clause | 98,304 | [tinyalsa-2.0.0.tar.gz](https://github.com/tinyalsa/tinyalsa/archive/v2.0.0/tinyalsa-2.0.0.tar.gz) | 97,553 | licence text with copyright notices |
| boost | 1.58.0 | BSL-1.0 | 86,016 | [boost_1_58_0.tar.bz2](https://archives.boost.io/release/1.58.0/source/boost_1_58_0.tar.bz2) | 70,394,057 | licence text with copyright notices |
| libzlib | 1.4 | Zlib | 86,016 | [zlib-1.4.tar.xz](https://www.zlib.net/zlib-1.4.tar.xz) | 1,320,316 | nothing |
| markupsafe | 2.1.2 | BSD-3-Clause | 73,728 | [MarkupSafe-2.1.2.tar.gz](https://files.pythonhosted.org/packages/95/7e/68018b70268fb4a2a605e2be44ab7b4dd7ce7808adae6c5ef32e34f4b55a/MarkupSafe-2.1.2.tar.gz) | 19,080 | licence text with copyright notices |
| ad5m-emulator | in-tree | GPL-2.0-or-later | 57,344 | this repository | | licence text with copyright notices; complete source with patches and build scripts |
| libffi | 3.4.4 | MIT | 45,056 | [libffi-3.4.4.tar.gz](https://github.com/libffi/libffi/releases/download/v3.4.4/libffi-3.4.4.tar.gz) | 1,362,394 | licence text with copyright notices |
| websocketpp | ac5d7ea5af97 | BSD-3-Clause | 8,192 | [websocketpp-ac5d7ea5af97.tar.gz](https://github.com/zaphoyd/websocketpp/archive/ac5d7ea5af9734de965688b54a7860259887b537.tar.gz) | 643,415 | licence text with copyright notices |
| rapidjson | a36110e11874 | MIT | 4,096 | [rapidjson-a36110e11874.tar.gz](https://github.com/Tencent/rapidjson/archive/a36110e11874bcf35af854940e0ce910c19a8b49.tar.gz) | 583,149 | licence text with copyright notices |
| zlib | 1.3.1 | Zlib | 4,096 | [zlib-1.3.1.tar.gz](https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz) | 1,512,791 | nothing |
| ext4 and FAT32 structures | | generated | 7,229,952 | this repository | | nothing |
| partition tables, environment, identity files | | generated | 33,280 | this repository | | nothing |

Source archives to offer: 15 files, 427,236,106 bytes; not downloaded or without SHA-256: buildroot-2026.08.2.tar.gz.
