# The published base pack

Published as [v1.1.0](https://github.com/maci0/ad5m-emulator/releases/tag/v1.1.0), from the
public commit that this tag names. Before that as
[v0.4.0](https://github.com/maci0/ad5m-emulator/releases/tag/machine-4) (tag `machine-4`) on 2026-12-24, on the same
day as [v0.3.0](https://github.com/maci0/ad5m-emulator/releases/tag/machine-3),
and on 2026-12-23 as [v0.2.0](https://github.com/maci0/ad5m-emulator/releases/tag/machine-2)
from `c95551a` and [v0.1.0](https://github.com/maci0/ad5m-emulator/releases/tag/machine-1)
from `11c7017`. The owner agreed on 2026-12-23 to base packs, the browser build of
QEMU and their source archives, but not to the original boot loaders and the uncut
`uboot-src.zip`. The executable for Linux goes with them, with links to the source
of Bun and its libraries instead of copies.
The table of components and "The C library" describe the packs of v1.1.0:
root file system `rootfs.tar` `7096f3ae` and the boot area of
`tools/bootchain/own` with OP-TEE (`36e26dbe`), both built from `c36820b`. Regenerate the table with
`tools/image/component_list.py` when that changes.

## Release, step by step

Only step 11 changes the public site. Until then the Pages workflow goes on with
the release of the present list.

`D` is `~/.cache/ad5m-emulator`, `WORK` a new directory outside the repository,
`R` is `$WORK/rootfs`, `TAG` the next version, for example `v1.2.0`. Names in capitals are yours
to choose, output directories have to be new. The commands are for bash.

Steps 1 to 4, 7, 9 and 11 need no file that is only on one computer, and no
account: sources, toolchains and the official packages have public addresses. The
two packages are at the addresses in `tools/image/make_recipe.py`, and
`KNOWN_OTA_SHA256` in `tools/image/geometry.py` has their hashes. Step 6 needs a
public commit with the same sources; steps 5, 8 and 10 need the right to write to
the public repository. Besides git, curl, Docker, Bun 1.5.0 and
[uv](https://docs.astral.sh/uv/):

- `tools/bootchain/own/build.sh`: a C compiler, bzip2, dtc, make, patch, python3,
  xxd and xz.
- `tools/bootchain/own/optee.sh`: git, make, patch, and a python3 with pycryptodome,
  pyelftools and cryptography.
- `build_disk.py`: mtools, and e2fsprogs 1.47.1 or later with libarchive. Debian 13
  has them as `e2fsprogs`, `libarchive13t64` and `mtools`. Ubuntu 24.04 has 1.47.0:
  run this command in a `debian:13` container there.

Tried on 2026-12-24 in a clone of the public repository on Ubuntu 24.04 with 4
cores and an empty cache: `rootfs.tar` `cd69da36` of v0.3.0 and `boot-area.bin` came out the same,
the base system takes 65 minutes, QEMU 11. A pack from another computer can have
another hash with the same content: the header of a gzip member depends on the version
of Python. The version that mtools writes into the boot sector of `p1` is
replaced by a fixed one.

1. Check that "Open before anything is published" has no open point.
2. Commit everything. `BUILT=$(git rev-parse HEAD)`. Build from this commit:

       tools/rootfs/build.sh $WORK           # $R/rootfs.tar
       tools/bootchain/own/optee.sh OPTEE     # OPTEE/artifacts: optee.bin and its source archive
       tools/bootchain/own/build.sh --optee OPTEE/artifacts/optee.bin AREA
       wasm/build.sh                         # build/wasm/qemu-system-arm.{js,wasm}
       scripts/build-iap.sh                  # build/iap/eboard_iap_64k.bin
       mkdir QEMU && cp build/wasm/qemu-system-arm.{js,wasm} build/iap/eboard_iap_64k.bin QEMU/

   If the hash of the bootloader is new, it needs a row in `tools/verify/reviewed-files.tsv`.
3. Per firmware version `V` with its official package `OTA`:

       uv run tools/image/build_disk.py --rootfs $R/rootfs.tar --ota OTA --ota-version V --boot-area AREA --out V.img
       uv run tools/image/make_recipe.py --disk V.img --ota OTA --out-dir PACK/V --manifest $R/rootfs-manifest.tsv --boot-area AREA > sum-V.json
       uv run tools/image/verify_recipe.py --disk V.img --recipe-dir PACK/V --ota OTA
       bun tools/verify/scan-artifact.ts PACK/V

4. Collect the source archives in `SRC`, on the tree with everything merged that the
   release will have: an earlier `licence-sources.json` can lack archives. The one of OP-TEE comes from step 2: put it
   into `$D/bootchain/downloads` first.

       bun install --frozen-lockfile --cwd web   # has the licence text of Vite
       SOURCES="--sources $WORK/src-dl --sources $WORK/br-out/legal-info/sources --sources $D/upstream"
       python3 tools/image/component_list.py --summary sum-5.2.0.json --components tools/rootfs/components.json $SOURCES --sources $D/bootchain --download $D/upstream --collect SRC > list.md
       uv run tools/image/licence_data.py --rootfs $R/rootfs.tar --components tools/rootfs/components.json $SOURCES --sources $D/bootchain/downloads --sources $D --download $D/upstream --collect SRC --check

   `--download` loads the archives that no build script leaves on the computer:
   those of Buildroot, dtc, glib, zlib 1.3.2, Emscripten, meshoptimizer and the
   group `native`.
   If `--check` finds a difference, run it without `--check` and commit the result.
   The licence page describes the published base, so a component that is new in the
   base comes onto it with the release and not before: iproute2 and sqlite with the
   third one. The group `native` is the exception: it describes the native QEMU.
5. Commit the snapshot of the repository in a clone of the public one, with the old
   list, and push neither `main` nor a tag. `main` follows in step 11: a site built in
   between would have the new page with the machine of the previous release, and
   a link made there could name a build that leaves the site. The tag follows in step 9:
   if a trial fails, a public tag would have to move. CI does not run for
   it, so go through the steps of `.github/workflows/ci.yml` in a fresh clone first.
   `stage` looks for the tag among those fetched from the public repository, so tell the clone where it will be:

       COMMIT=$(git -C CLONE rev-parse HEAD)
       git -C CLONE update-ref refs/remotes/origin/tags/TAG $COMMIT

6. Collect and check the release. This uploads nothing:

       bun tools/verify/packs.ts stage TAG OUT --sources SRC --public CLONE --commit $COMMIT --built $BUILT --qemu QEMU/qemu-system-arm.wasm --emmc hs200 --previous web/src/disk/published-packs.json 5.2.0=PACK/5.2.0 5.1.9=PACK/5.1.9

   `--previous` is the list that is live. Its release goes into `earlier`, see "Earlier
   releases". The second release did without: v0.1.0 made no links. `stage`
   stops if the new list lacks the release that the public `main` lists.
7. The program `ad5m-emulator` contains the list, so new packs or a new browser
   QEMU need a new version of it. Put the version into `tools/package.json` before
   step 5, and make the program as in [Release of the program](#release-of-the-program),
   steps 2 to 5. Its files go into the same release.
8. Check that `tools/native-parts.json` still names a release that has the native
   QEMU. A new one is made by `scripts/build-bundle-qemu.sh`.
9. Upload as a draft and look at it. The Pages workflow cannot read a
   draft:

       gh release create TAG OUT/* --repo maci0/ad5m-emulator --draft --title TAG --notes-file NOTES
       gh release view TAG --repo maci0/ad5m-emulator --json assets --jq '.assets[] | "\(.size) \(.name)"'

   When the site of step 10 and the programs are tried, push the tag, and only then
   publish. Without the tag GitHub makes one from the public `main`:

       git -C CLONE push origin $COMMIT:refs/tags/TAG
       git ls-remote https://github.com/maci0/ad5m-emulator refs/tags/TAG   # has to be $COMMIT
       gh release edit TAG --repo maci0/ad5m-emulator --draft=false

10. Try the site before the release is published. `staged.ts` answers for the release from `OUT`:

        cat >staged.ts <<'END'
        const real = fetch;
        globalThis.fetch = (async (url: string, options?: RequestInit) => {
          const name = String(url).split(`/releases/download/${process.env.TAG}/`)[1];
          if (name === undefined) return real(url, options);
          const file = Bun.file(`${process.env.OUT}/${name}`);
          if (!(await file.exists())) return new Response(null, { status: 404 });
          return new Response(options?.method === 'HEAD' ? null : file, { headers: { 'content-length': String(file.size) } });
        }) as typeof fetch;
        END

        cp OUT/published-packs.json web/src/disk/
        bun tools/verify/packs.ts machine     # VITE_MACHINE=machine-.../
        bun tools/verify/packs.ts forge-x KEEP  # VITE_FORGE_X=forge-x-.../
        env $(bun tools/verify/packs.ts machine) $(bun tools/verify/packs.ts forge-x KEEP) VITE_OPENING=opening/ bun run --cwd web build
        # opening.tar: address and SHA-256 are in .github/workflows/pages.yml
        mkdir dist/opening && tar -xf opening.tar -C dist/opening
        TAG=TAG OUT=OUT bun --preload ./staged.ts tools/verify/packs.ts fetch dist --forge-x KEEP
        bun tools/verify/site-files.ts write dist
        bun tools/verify/scan-artifact.ts dist

    Start the real firmware from this site in a browser. After the release is published, the same
    `fetch` without `TAG`, `OUT` and `--preload` tries the real addresses.

11. Commit `web/src/disk/published-packs.json` on top of `COMMIT`, with a new browser QEMU
    also its `tools/image/qemu-notices/browser.txt` and `web/src/licences`, else only texts, and push both to the public `main`. The Pages workflow does
    the rest.
12. Check the live page:

        bun tools/verify/site-files.ts fetch https://maci0.github.io/ad5m-emulator/ LIVE
        bun tools/verify/scan-artifact.ts LIVE
        curl -sD- -o /dev/null -H 'Range: bytes=100-611' https://maci0.github.io/ad5m-emulator/firmware/DIR/base.pack

    The last one has to say 206, `content-range: bytes 100-611/SIZE` with the size
    of the pack, and no `content-encoding`. Then start the real firmware in a
    browser until Klipper is ready, once per version.

To take it back, revert both commits on `main`. The list alone would leave the new
page with the machine of the previous release.

### What the workflow does with the list

1. `packs.ts machine` writes `VITE_MACHINE=machine-HASH/` for the build of the
   site. `HASH` depends on the `.js`, the `.wasm` and the bootloader, so a cached
   file never meets one of another build.
2. After the build, `packs.ts fetch dist` downloads packs and QEMU build. It
   compares size and SHA-256 with the list, does the same for every release in
   `earlier`, refuses `local_only` recipes, and
   stops if the release lacks a source file. A pack needs the U-Boot archive of
   the licence page with the same SHA-256, QEMU every archive of its group, and
   both our own source. The other parts of the packs are only compared by `stage`, since
   the page can name a part of the next release. It also stops if the site has another `qemu*.wasm` or was
   built without the address of step 1. Files are written after all are checked.
3. The file list is written and compared, and the scanner runs over the whole
   site.

### Forge-X on the site

The site has the package of Forge-X 1.4.2 in `forge-x-1.4.2/`, unchanged and
under its own name, for the [ready-made stick](running.md#ready-made-sticks). It
is neither in git nor in a release of ours.

1. Before the build, `packs.ts forge-x` downloads it from Forge-X's own release
   and compares size and SHA-256 with `web/src/disk/installers.ts`. It then writes
   `VITE_FORGE_X=forge-x-1.4.2/` for the build. The workflow keeps the file
   between runs, and it is compared again each time.
2. After the build, `fetch --forge-x` copies it into the site, with the texts of
   the licences page beside it: the four licence files of its tag, unchanged, and
   `SOURCE.txt`, which is `tools/image/forge-x-source.txt`.

If the right file cannot be had after two tries, the step still succeeds, with a
warning at the top of the run. The site is then built without the package, and a
visitor downloads it from GitHub. No other file is ever published in its place.

The package has files of FlashForge, which the scanner would refuse. It is
accepted by its SHA-256 alone, in `ACCEPTED` of `scan-artifact.ts`, by a decision
of the owner. A new version of Forge-X needs a look into its package, a new
decision, and a change of `installers.ts`, `FORGE_X_DIR`, `ACCEPTED`, the entry in
`tools/image/licence-sources.json` and `forge-x-source.txt`;
`tools/verify/forge-x.test.ts` fails until they agree.

### Earlier releases

A link to a saved state only works with the QEMU build, bootloader and base pack
it was made with. `earlier` in `published-packs.json` lists the releases that the
site keeps, newest first, each with the fields of the top level. More than links
depends on them:

| What a visitor has | Needs of its release |
|---|---|
| A link to a state | QEMU build, bootloader and pack |
| A printer kept in the browser | the pack; it runs in the present QEMU build |
| A saved machine | the pack and the QEMU build |
| A printer kept by `tools/local.ts` | only the recipe, for `add_ons`; its disk is whole |

The changes of a kept printer are blocks over one base. On any other they would
destroy its file systems, so no code moves them, and a new release never touches
them. "Your printers" in the start panel starts each with its own pack. A new
printer gets the present one, and both can stand side by side. The note beside
the changes names the recipe. Printers from before that note are found by the
hash of the recipe as the page writes it (`recipeId()`), for which the page
reads the listed recipes of that version once.

Without its release in the list a kept printer cannot start. The page says so and
keeps the disk until the visitor deletes it. Its disk cannot be exported then
either: most blocks are in the pack that is gone.

The top level is the current release, and the only one in the source picker, on
the licence page and in the executable.

**A release named in `earlier` must not be deleted**, nor any of its files: every
build of the site downloads it again and stops if a file is missing or differs.
The rows of its bootloader in `tools/verify/reviewed-files.tsv` stay too.

Releases with the same file share its directory, which is fetched once. The
source archives of an earlier release have to be in that release, but are not
compared with the licence page, which names the current ones.

`fetch` stops before any download if the site would have more than 900 MB. Pages
allows 1 GB. A new pack pair and QEMU build take about 98 MB, so one urgent
release still fits by raising `MAX_SITE` in `packs.ts`. The lasting remedy is to
take the oldest entry out of `earlier`. Its links then stop working, and so do
the printers and saved machines that visitors made with its packs. Nobody can
count those, so prefer to raise the limit as long as Pages allows it.

`publishedFirmware()` in `web/src/disk/published.ts` gives the source picker its
`firmware` option.

### Files of a machine

A site built with `VITE_MACHINE=DIR/` needs three files in `DIR`:

| File | From |
|---|---|
| `qemu-system-arm.js`, `qemu-system-arm.wasm` | one run of `wasm/build.sh`; they work only as a pair |
| `eboard_iap_64k.bin` | `scripts/build-iap.sh` |

`stage --qemu DIR/qemu-system-arm.wasm` takes all three from `DIR` into the
release and pins them in `published-packs.json`.

The scanner cannot look into the bootloader. It passes by its row in
`tools/verify/reviewed-files.tsv`, which names the commit of `firmware/eboard_iap`.
Every change of that program needs a new row, with the hash of a build in an
empty directory.

The steps of the workflow ran locally on 2026-12-23, with a local server for the
release. With the empty list the site has the same 108 files, byte for byte, as
with the workflow before this change. With both packs and the QEMU build
(`.wasm` `61cea950`, `.js` `300f4ed6`, bootloader `952ecb5d`) it has 115 files and
passes the scan. In Chromium, from a server that compresses and answers ranges
like Pages, Klipper of 5.2.0 was ready 54 s after the start.

With the packs of the table below, both versions print the stock
`Cube-PLA-Test.gx` to "Printing completed", in the native QEMU and in Chromium
with `.wasm` `61cea950`, the way a visitor starts it:

| Run | Printer time | Wall time | Largest error, printing | Travel |
|---|---:|---:|---:|---:|
| native, 5.2.0 | 900 s | 1041 s | 0.0066 mm | 0.0070 mm |
| native, 5.1.9 | 900 s | 1035 s | 0.0064 mm | 0.0080 mm |
| browser, 5.2.0 | 885 s | 1814 s | 0.0065 mm | 0.0084 mm |
| browser, 5.1.9 | 885 s | 1812 s | 0.0066 mm | 0.0071 mm |

Printer time counts from power on, the browser's wall time from the click on
"Download". All runs end some time after the last plastic, the browser runs 45 s
after it. Two to four of them ran at once, at host loads of 18 to 49, so a quiet
computer is faster: the print itself went at 0.27 to 0.47 times the real speed in
the browser.

## Random seed

A first start waits for the kernel's random numbers: with the stock kernel nothing else fills the pool, and one program waits in `getrandom()`. A seed on the disk ends that wait. `/etc/init.d/S00seed` of the base system uses it.

| | |
|---|---|
| Place | Sector 73720 of the eMMC, byte 37,744,640, 512 bytes. Outside all partitions, in the last 4 KiB before p1. Zeros in every published pack and recipe |
| Bytes 0 to 15 | `AD5M-RANDOM-SEED` |
| Bytes 16 to 47 | 32 random bytes |
| Bytes 48 to 511 | 0 |

- Whoever makes the disk writes the sector once: the page with `crypto.getRandomValues`, the native program with `randomBytes` of `node:crypto`. Every machine gets its own. **A seed is never published and never the same for two machines**: programs make keys from these numbers, for example the SSH key of the Forge-X tunnel.
- A recipe with the field `seed` tells the page and the program that its base system uses one. Saved machines and kept disks contain the sector. A link has no disk contents, so it carries the seed as a field of its own, and the page writes it before the first instruction: only then does the link replay exactly. Whoever gets a link or a saved machine can compute the keys that this printer makes.
- The script takes the seed off the disk, gives it to the kernel, and writes a new one from the numbers that follow. A start that is cut off in between leaves none; the next one waits as before.
- Without the name in bytes 0 to 15 nothing happens. That is the state of old links and of images that a visitor brings.

Measured in the native emulator with 5.2.0: the kernel reports `crng init done` at 4.9 s of its clock with a seed. Without one it had not within 24 s.

## Release of the program

One series of versions, tag and title alike: `v1.0.0`, `v1.1.0`. Fixes count up the
last number, new functions the middle one. `tools/package.json` has the number;
`--version`, `update` and the page show it. The releases v0.1.0 to v0.4.0 have the
tags `machine-1` to `machine-4`, which stay: the site, its workflows and programs
that people have use these addresses. No release is ever deleted, and no file in it
replaced: programs of every version look for their parts there.

For a release with packs, as v1.1.0, first go through steps 1 to 6 of the packs
above, with the version as `TAG`. A release that
brings only the program begins with step 1 here.

1. Put the version into `tools/package.json` and commit the snapshot in a clone of
   the public repository. Push neither `main` nor the tag, as in step 5 of the packs. README,
   `scripts/install.sh` and the link "Run locally" lead to the latest release: the
   public `main` gets them in step 7 and not before.
2. Make the programs of all systems from that commit. `bun compile` builds only for its
   own system, so `.github/workflows/bundles.yml` does it. With packs, a commit on top
   of `COMMIT`, here `LIST`, holds the `published-packs.json` of `packs.ts stage` and, with a new browser
   QEMU, its `browser.txt` and the licence data. The programs contain all of that.
   Before the release is published, the trials of the workflow stop with 404 for its
   packs, since they have only the native files; the jobs then need the packs of the draft. Push `LIST` to
   `trial/bundles`, which also makes its parent `COMMIT` public, and go on only if every job is green, the one on Intel too. All jobs have to print the same line
   `content SHA256`. Load the artifacts, not `next-macos-x64`:

       for s in linux-x64 macos-arm64 macos-x64 windows-x64; do gh run download RUN --repo maci0/ad5m-emulator -n ad5m-emulator-$s -D RUNS/$s; done
       mkdir PROGRAMS
       for s in linux-x64 macos-arm64 macos-x64; do cp RUNS/$s/ad5m-emulator PROGRAMS/ad5m-emulator-$s; done
       cp RUNS/windows-x64/ad5m-emulator.exe PROGRAMS/ad5m-emulator-windows-x64.exe
       bun tools/verify/scan-artifact.ts PROGRAMS    # two notices for openssl per file, see tools/verify/README.md

3. Collect the files, from a clone at `COMMIT`, with packs at `LIST`: `LICENCES.txt` names the
   release of the list that is there. `OUT` gets the programs under their
   names, the source of the commit and `SHA256SUMS`. If `native-parts.json` pins
   files for this version, it also gets them (`NATIVE` is what `pin-native.ts`
   wrote), their licences and their sources (`SRC` of step 4 of the packs).
   `PACKS` is what `packs.ts stage` wrote:

       bun tools/verify/stage-program.ts OUT --programs PROGRAMS --public . --commit $COMMIT --native NATIVE --sources SRC --packs PACKS

4. Try exactly these files, in a new home directory:

       bun tools/verify/serve-release.ts OUT X.Y.Z 18765 &
       export AD5M_RELEASES=http://127.0.0.1:18765 HOME=$(mktemp -d)
       sed "s|releases=http.*|releases=$AD5M_RELEASES|" scripts/install.sh | sh
       ~/.local/bin/ad5m-emulator            # until the home screen
       ~/.local/bin/ad5m-emulator update --check
       bun tools/verify/try-native.ts OUT/ad5m-emulator-linux-x64 OUT   # stick, saved disk, Ctrl-C, closed window, 4 minutes

   `AD5M_RELEASES` leads the program to another place for its updates, the native QEMU and
   the packs. It is only for this trial.
5. For v1.1.0 only: v1.0.0 and the new program take turns, first with a printer that
   v1.0.0 made, then with one that the new program made in HS200. 10 minutes together:

       bun tools/verify/try-move.ts OUT/ad5m-emulator-linux-x64 NEW_DIR   # delete NEW_DIR afterwards
       bun tools/verify/try-move.ts OUT/ad5m-emulator-linux-x64 NEW_DIR --new-first

6. Upload all of `OUT` as a draft, compare names and sizes, try the site with packs (step 10 there), push the tag, and
   publish it as the latest release:

       gh release create vX.Y.Z OUT/* --repo maci0/ad5m-emulator --draft --title vX.Y.Z --notes-file NOTES
       gh release view vX.Y.Z --repo maci0/ad5m-emulator --json assets --jq '.assets[] | "\(.size) \(.name)"'
       git -C CLONE push origin $COMMIT:refs/tags/vX.Y.Z
       gh release edit vX.Y.Z --repo maci0/ad5m-emulator --draft=false --latest

   The notes begin with the line that installs it, one download per system and how
   to start it, with one or two sentences about the warning at the first start in
   Windows and macOS. What the program and the page load by themselves comes below,
   under "Parts that the program and the page load by themselves".
7. Right after that push the commit to the public `main`, with packs together with
   the commit of the list (steps 10 to 12 of the packs), so that nobody meets a line
   that does not work yet. Then run the line of the README for each system in a new
   home directory, without `AD5M_RELEASES`, and `try-native.ts` with only the installed
   program: it then loads everything from the public release.

### The order for v1.1.0

Scene, room and sound go into `main` when they are ready. These eleven wait until the
release is prepared, and are merged in this order. The full gates run once, after the
last of them.
Each publication of the site shows the guide of `main`, and `build-local.sh` stops
while a QEMU is not pinned, so from the first of them on until the release nothing
else is published. If v1.0.1 is needed in that time, it is made from the public
`main`.

1. **feat/qemu-v1.1-hold**, all of QEMU: the four native ones and the one for the browser
   are built from one commit. Before it:
   - It is decided whether the shared maths is in it. With it Linux gets new
     files too; without it Linux keeps those of v1.0.0.
   - The trial of the port is green on each system that v1.1.0 will have, with the
     right digest. A system that fails is taken out of `native-parts.json` in 2; it then
     has `--browser` only, and guide and notes say so.
   - Runs of the program (`bundles.yml`) reach the home screen there
     with the QEMU of a trial run.

   After it: build all five from the merge commit and note their SHA-256. Files of
   earlier runs are not used.
2. **feat/licences-r11**, which contains feat/native-parts, feat/try-native and
   fix/qemu-notices. Before it:
   - `pin-native.ts v1.1.0` has written the final files of 1, and
     `pin-native.ts --check` passes.
   - `licence-sources.json` lists what is linked into the QEMU of every system that is
     pinned, from its link map, macOS too, and Linux again if it is new.
     `licence_data.py --check` finds no difference after the merge with 3.
   - `tools/image/qemu-notices/` has a new list for each pinned system, made from the
     build directories of the final files (below, "The native QEMU"). The list of macOS is made where its QEMU is built.
3. **fix/link-cut-hold**, which contains feat/page-seed-hold and feat/rootfs-r11: the
   start through U-Boot with the new packs, the random seed and the mode of the eMMC. It
   comes after 2: without the change of `tools/local.ts` there the type check of `tools/`
   fails. Before it:
   - The browser QEMU of 1 is final: the packs are staged with it.
   - Saved machines and links of the earlier releases still open.

   After it: steps 1 to 4 of the packs, for 5.2.0 and 5.1.9. `packs.ts stage` needs the
   final commit, so the list `published-packs.json` is made after 11 and not here.
4. **feat/emmc-program**, which contains feat/move-printers, after 2 and 3, because its
   guide describes v1.1.0. Before it:
   - `native-parts.json` of 2 names the new QEMU: that of v1.0.0 refuses to start a new
     printer with it.
   - `move-printers.test.ts` passes on Linux; the trial with the published v1.0.0
     follows with the final file in step 5 above.
5. **fix/test-tools-hold**: `build-iap.sh` when two builds fetch the compiler at once, and
   `cut.py` without `screendump`. It changes no file of QEMU, so the files of 1 stay.
6. **fix/share-test-hold**, after 3: only `wasm/test/share-page.mjs`, a test with the real
   firmware. Before it: the lanes of the browser pass with it.
7. **docs/page-names-hold**: only documents, the right names of the pages in old
   measurements.
8. **feat/port-v1.1-hold**: patch 0169 for macOS and `build-port-qemu.sh`. Before it: the
   files for Linux, Windows and the browser built from it have the bytes that are pinned.
9. **feat/rootfs-r11** again: the pack no longer depends on the version of mtools, and
   `packs.ts` knows the source of OP-TEE. Up to `1646a81`: MIT-CMU in its licences.
10. **docs/known-limit-hold**: only documents, a known limit of saved machines.
11. **docs/tick-booking-hold**: only documents, the proofs and the speed of patch 0164.

Then set the version to 1.1.0, let README and guide name both lines of the
installer, and run `packs.ts stage v1.1.0`. The tag is pushed last, see step 9 of the packs. Its list is final; note its
SHA-256. It goes to `main` only after the release is published, in one commit with the new
`tools/image/qemu-notices/browser.txt` and its licence data: a test compares the hashes of
the two. The rest are the steps above, from 2 on.

### Windows and macOS

A push to the branch `trial/bundles` runs `.github/workflows/bundles.yml` on Linux,
Windows and macOS (arm64 and x64). It builds the QEMU for each system and stops for one
whose bytes are not those of `native-parts.json`. The page is built with the Bun of the
runner. The files for Intel Macs are made on Apple silicon, the program with the Bun for
Intel (`COMPILE_BUN`), and tried on an Intel Mac. The workflow names the version of Xcode
for the QEMU of macOS, but Homebrew's tools have none, and after a change there the files
can have other bytes. `.github/tools-macos-*.txt` has the versions that made the pinned
files; the log shows the difference.

- `try-program.ts`: install script, page of `--browser`, update and rollback while
  it runs, end. For a release that is not public yet it takes the directory with its files.
- `try-native.ts`: the official firmware reaches its home screen, mounts the stick,
  writes to its disk, ends at Ctrl-C, starts again from that disk, ends when its window
  is closed, and starts a third time.
- `try-move.ts`, only on Linux: the published v1.0.0 and this program take turns with a
  printer that each of them made.

The program loads the firmware into the temporary directory of the runner; it is in no
artifact, cache or log. Until `tools/package.json` has the version 1.1.0, the workflow
puts it in for the trial. It publishes nothing.

| | Linux | macOS | Windows |
|---|---|---|---|
| downloads | `~/.cache/ad5m-emulator/local` | `~/Library/Caches/ad5m-emulator` | `%LOCALAPPDATA%\ad5m-emulator\cache` |
| printers | `~/.local/share/ad5m-emulator/printers` | `~/Library/Application Support/ad5m-emulator/printers` | `%LOCALAPPDATA%\ad5m-emulator\printers` |
| program | `~/.local/bin` | `~/.local/bin` | `%LOCALAPPDATA%\Programs\ad5m-emulator` |
| lock | abstract socket | `open` with `O_EXLOCK` | named pipe |
| pause and end of QEMU | signals | signals | a second QMP socket |
| QEMU ends with its starter | `setpriv --pdeathsig` | `-run-with exit-with-parent=on` | job of `Bun.spawn` |

Windows renames a running `.exe` but does not overwrite it: an update moves it to
`ad5m-emulator.previous.exe`, and one that still runs from the update before to
`ad5m-emulator.old-TIME.exe`, which the next update deletes.

## Our own source

The release holds this repository as `ad5m-emulator-COMMIT.tar.gz`. `COMMIT` is
one of the public repository, since nobody else can find a local one. A public
commit is a snapshot, so `stage` compares contents: `qemu/`, `scripts/`, `wasm/`,
`tools/bootchain/`, `tools/rootfs/` and `firmware/` must have the same files there
and in the local commit that the binaries were built from (`--built`). It also
stops if the commit is neither on the public `main` nor the public tag of the
release, or if a build script takes files from another repository of ours: the
release would lack them. `--public` names a clone; `stage` does not fetch, so
update it first.

`stage` cannot see whether `--built` really is the commit that `rootfs.tar`, boot
area and QEMU came from.

## Sizes and time

| | 5.2.0 | 5.1.9 |
|---|---:|---:|
| Raw base data | 119,628,800 | 119,628,800 |
| `base.pack` | 44,216,260 | 44,215,933 |
| `recipe.json` | 77,035 | 77,035 |
| `recipe.json` with gzip | 28,471 | 28,452 |

`verify_recipe.py` finds no wrong sector in either, and the scanner passes both.

These are the packs of v0.1.0. Those for the second release, from
`rootfs.tar` `730065a8` (built from `b8f16aa`) and the same boot area, have
`add_ons: true` in the recipe:

| | 5.2.0 | 5.1.9 |
|---|---:|---:|
| Raw base data | 120,460,288 | 120,460,288 |
| `base.pack` | 44,693,535 | 44,693,492 |
| `recipe.json` | 77,276 | 77,276 |
| `recipe.json` with gzip | 28,618 | 28,581 |
| SHA-256 of `base.pack` | `7e710914a159` | `f3e47b34a711` |
| SHA-256 of `recipe.json` | `a1c63b1568eb` | `3785b0d2f312` |

Both pass the same two checks, and a second build gives the same bytes. Their
source archives are those of v0.1.0 with glibc 2.25 in place of 2.21, plus
bash 5.2.37 and our patch for Qt.

Those for the third release, from `rootfs.tar` `cd69da36` (built from `6bc2b87`)
and boot area `6772dca9`, also have `forge_x_usb: true`:

| | 5.2.0 | 5.1.9 |
|---|---:|---:|
| Raw base data | 122,881,024 | 122,881,024 |
| `base.pack` | 45,958,962 | 45,959,050 |
| `recipe.json` | 78,409 | 78,409 |
| `recipe.json` with gzip | 29,118 | 29,104 |
| SHA-256 of `base.pack` | `0896e096247e` | `5876481a6870` |
| SHA-256 of `recipe.json` | `c5d01464aab1` | `1b1f13c290f3` |

Both pass the same two checks, and builds in two worktrees gave the same bytes.

Those for the fourth release, from `rootfs.tar` `855508c5` and the same boot area.
One file is new, the camera page of `/opt/mjpg-streamer`:

| | 5.2.0 | 5.1.9 |
|---|---:|---:|
| Raw base data | 122,881,024 | 122,881,024 |
| `base.pack` | 45,958,971 | 45,959,059 |
| `recipe.json` | 78,409 | 78,409 |
| `recipe.json` with gzip | 29,106 | 29,076 |
| SHA-256 of `base.pack` | `3ed532a972ab` | `eec814d83700` |
| SHA-256 of `recipe.json` | `1af7e3212ed8` | `7c7b83c8a574` |

Both pass the same two checks. `rootfs.tar`, boot area, bootloader and both builds
of QEMU have the same bytes from this computer and from a rented one.

Those for v1.1.0, from `rootfs.tar` `7096f3ae` and boot area `36e26dbe` with OP-TEE.
New in the base are `S00seed`, `fw_printenv`, `fw_setenv` and their settings; the
recipe has the place of the random seed:

| | 5.2.0 | 5.1.9 |
|---|---:|---:|
| Raw base data | 123,548,672 | 123,548,672 |
| `base.pack` | 46,319,762 | 46,319,870 |
| `recipe.json` | 79,260 | 79,260 |
| `recipe.json` with gzip | 29,265 | 29,236 |
| SHA-256 of `base.pack` | `4d3977addbf5` | `7446ebc9f139` |
| SHA-256 of `recipe.json` | `5dec072eda39` | `8640b12c49d0` |

Both pass the same two checks. `rootfs.tar`, OP-TEE, boot area and packs have the same
bytes from two rented computers, the second one from a copy of the commit and
public addresses only.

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
| "Each file included in a release must be under 2 GiB", up to 1000 files, no limit on total size or bandwidth | v1.1.0: largest file 242 MB; 83 files, about 1.27 GB with the programs and the native QEMU of four systems | [About releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) |
| "GitHub blocks files larger than 100 MiB" in git, warning from 50 MiB | 44 MiB per pack would pass, but stay in the history for good | [Large files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github) |
| "Published GitHub Pages sites may be no larger than 1 GB" | 484 MB, 162 files: v1.1.0, v0.4.0, v0.3.0 and v0.2.0 as earlier releases, the opening recording and Forge-X | [Pages limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits) |
| Soft limit of 100 GB per month | about 2,800 starts of the machine: 34 MB of the pack until 20 s after Klipper is ready, and 2 MB for QEMU | same page |
| Deployment stops after 10 minutes | 14 s with 112 MB | same page |
| The artifact has to be "under 10GB", 1 GB recommended, without links | about 484 MB, no links | [upload-pages-artifact](https://github.com/actions/upload-pages-artifact#artifact-validation) |

### How Pages delivers the files

Measured on the live site on 2026-12-23, with files that are there today:

- **Ranges:** a `.glb` with `Accept-Encoding: identity` gives 206 and counts the
  bytes of the file. With `gzip` the range counts the compressed bytes. Browsers
  send `identity` with a range (seen in Chromium for all 186 ranges of a start),
  and every chunk is checked by hash, so a wrong range is an error and not wrong
  data.
- **Compression:** `.glb` and `.js` come with gzip, `.bin.gz` without. For `.wasm`
  both are fine: the page then shows no total while it loads.
- **Content type:** Pages takes it from [mime-db](https://github.com/jshttp/mime-db),
  which has `application/wasm` for `.wasm` and nothing for `.pack`. The page does
  not depend on either: it wraps the `.wasm` in an answer with the right type and
  reads packs as bytes. The `.js` needs a JavaScript type and has one.
- **Cache:** `max-age=600` for everything. For up to ten minutes after a release a
  browser can hold the old page, which asks for directories that are gone. The
  same happens to a machine that runs during a deployment: it reads the pack while
  it runs. Loading the page again helps.

### Only on the public site

Measured there on 2026-12-23 with v0.2.0:

- A range of a `.pack` with `identity` gives 206, the size of the file and no
  `content-encoding`; the type is `application/octet-stream`. With `gzip` the
  range counts compressed bytes, as for a `.glb`.
- With 112 MB the workflow took 53 s for build, scan and upload, and 19 s for the
  deployment.

Not known: whether Pages limits the about 190 range requests of a start. A
publication gives every file a new ETag, see "Cache" and the ledger.

## What has to go with it

A reading of the licences, not legal advice.

- **Licence texts:** on the page `licences.html`, for the pack, for QEMU and for
  the page's own parts. The pack also has them under
  `/usr/share/licenses/COMPONENT/`. The build fails if a text, version or
  copyright line is missing, or if the site contains an unlisted package.
- **Credits** to FreeType, the Independent JPEG Group, OpenSSL, Eric Young and
  the University of California: on the same page.
- **Source of the pack:** the archives and patches of the components marked
  "complete source", in the same release: 21 archives, 503,058,584 bytes. Qt
  alone is 242 MB.
- **Build scripts of the pack:** `tools/rootfs` of this repository, Buildroot,
  whose commit `tools/rootfs/build.sh` names.

### Loader, U-Boot and OP-TEE

`tools/bootchain/own` builds the boot area from our loader, from U-Boot, which is
GPL-2.0, and from OP-TEE. The source of U-Boot is
`u-boot-2018.05-fc662c13f3fd-cut.tar.bz2` (14,250,701 bytes, `d5d15089`) with
`u-boot.patch`, `u-boot.config` and `ad5m.dts` in our own source. The boot chain made from the stock parts is refused twice: no entry with
a licence question has its hash in `boot-area.tsv`, and the scanner finds 1,170
listed blocks in it. 11 blocks of our U-Boot, each in both copies, are in the
stock U-Boot too: clock and scaler tables and MMC messages from GPL-2.0 files.
`derive-open-blocks.ts` takes them from the pinned build.

The archive is ours: `tools/bootchain/own/source.py` makes it from
`uboot-src.zip` (30,928,349 bytes, `d4233e9c`), which holds files that must not
be published. `REMOVED.tsv` in the archive lists the 256 files that are left
out, with the reason. The build does not need them: `build.sh` with this archive
alone gives the pinned `boot-area.bin` and `env.bin`. See
[bootchain-own.md](bootchain-own.md), "Source archive". The licence page, the
component list and the release check pin this archive; the page and the list name
the original as its origin. `open-blocks.tsv` names the original only, because it
records where the bytes come from.

OP-TEE is built by `optee.sh` from optee_os 3.7.0 and from files of `ad5m-decomp`
at `ae6640a3`. The result equals the printer's byte for byte, and the owner
decided on 2026-12-25 to publish it with its source,
`optee-3.7.0-ad5m-decomp-ae6640a3.tar.bz2` (4,610,345 bytes, `74ab4d36`), which
`optee.sh` writes too. 142 of its blocks are in `open-blocks.tsv`. How it was made
and who gave the licence lines: [bootchain-own.md](bootchain-own.md), "OP-TEE".

### QEMU in the browser

QEMU is GPL-2.0, and glib is linked into it statically. So the release that the
site points to needs the complete source of the WebAssembly file:

| Part | Where it comes from |
|---|---|
| QEMU 11.2.0, 183,816,732 bytes | `qemu-11.2.0.tar.xz` |
| libfdt, 205,556 bytes | `dtc-b6910bec1161.tar.gz`. The QEMU archive lacks it; the build clones this commit |
| glib 2.84.0, 5,613,328 bytes | `glib-2.84.0.tar.xz` |
| Our patches, devices and build scripts, and the eboard bootloader (MIT) | `ad5m-emulator-COMMIT.tar.gz`, see "Our own source" |

zlib 1.3.2 and Emscripten 5.0.2 (with musl, compiler-rt and dlmalloc) do not ask
for source. Their archives, 36 MB, go along so that the build can be repeated.
The list of linked parts comes from the linker trace of `feat/wasm` on
2026-12-23. Its toolchain image is built without hash checks and takes the
Emscripten base image by tag, so the archives are the same versions, but not
proven to be the same bytes.

### The native QEMU for Linux

`ad5m-emulator` downloads `qemu-system-arm` and `qemu-img`, linked statically, as
programs of their own. They must not be in one file: QEMU is GPL-2.0-only as a
whole, and the program is under version 3 or later. They came first in the archive
`ad5m-emulator-native-linux-x64.tar.gz` of v0.4.0, and v1.0.0 has the same bytes
as `qemu-system-arm-linux-x64` and `qemu-img-linux-x64`. `tools/native-parts.json`
names release, size and SHA-256 per system. `tools/parts-licences.ts` writes the
notices and texts, from the data of the licence page, into `LICENCES.txt`.

Files inside QEMU have licences of their own, mostly MIT and BSD, that ask for
their notice beside the program. `tools/image/qemu-notices/` has one list per
build, made from the records of the build itself, so it needs the directory
`obj` of the build that made the published files, and its source tree:

    python3 tools/image/qemu_notices.py files build/wasm/obj qemu-system-arm.js > .scratch/browser.list
    python3 tools/image/qemu_notices.py text .scratch/qemu-11.2.0 .scratch/browser.list "Notices in the source files of the QEMU in the browser" build/wasm/qemu-system-arm.js build/wasm/qemu-system-arm.wasm > tools/image/qemu-notices/browser.txt
    python3 tools/image/qemu_notices.py files build/bundle-qemu/obj qemu-system-arm qemu-img > .scratch/linux-x64.list
    python3 tools/image/qemu_notices.py text .scratch/qemu-11.2.0 .scratch/linux-x64.list "Notices in the source files of qemu-system-arm and qemu-img for Linux" build/bundle-qemu/qemu-system-arm build/bundle-qemu/qemu-img > tools/image/qemu-notices/linux-x64.txt

Then `licence_data.py` as in step 4. A notice that it does not know stops it. The
lists name the SHA-256 of their program files, and a test of the licence page
fails when others are published or pinned. For Windows and macOS the build directory
is the `obj` of `scripts/build-port-qemu.sh`; their lists are texts of `qemu` in the
group `native-port`, named "Notices in the source files, SYSTEM", with `"list": true`. `LICENCES.txt` of v1.0.0 was made before the
list; the source archives of that release have all these files with their notices.

The release needs the complete source of all that is linked in, the group `native`
of `tools/image/licence-sources.json`. `licence_data.py --collect` copies it, and
`stage` stops if one is missing. These come on top of the archives of the browser
build:

| Part | Archive | Bytes |
|---|---|---:|
| pcre2 10.50, only for the build of glib | `pcre2-10.50.tar.bz2` | 2,570,952 |
| musl 1.2.5, for log, exp and pow, from v1.1.0 on | `musl_1.2.5.orig.tar.gz` | 1,080,786 |
| libslirp 4.9.8 | `libslirp_4.9.8.orig.tar.bz2` | 139,255 |
| glibc 2.41 | `glibc_2.41.orig.tar.xz` | 20,323,540 |
| glibc, changes by Debian | `glibc_2.41-12_deb13u6.debian.tar.xz` | 538,464 |
| GCC 14.2.0, for libgcc | `gcc-14_14.2.0.orig.tar.gz` | 94,299,633 |
| GCC, changes by Debian | `gcc-14_14.2.0-19.debian.tar.xz` | 2,577,016 |

121 MB together. The licences of pcre2 and libslirp do not ask for the source, nor
does the exception of GCC; they go along so that the build can be repeated. QEMU's
own licence and the LGPL of glib and glibc do ask.

`scripts/bundle/Dockerfile` pins the base image, the day of the Debian packages,
the versions of `libc6-dev` and `gcc-14`, and the archives. When one changes, change
`licence-sources.json` with it; a test compares the two. libslirp comes from
Debian's snapshot archive: GitLab sent the same address once as gzip and once as
bzip2. Version 4.9.9 is not there yet. It fixes a double free when a connection of
the guest is refused, which `restrict=on` does not let the guest open.

### The native QEMU for Windows and macOS

For v1.1.0, not published yet. `scripts/build-port-qemu.sh` builds it, see
[native-qemu.md](native-qemu.md). In `tools/native-parts.json` a system whose
files are not made yet has `"files": null`: `scripts/build-local.sh` and
`stage-program.ts` then stop. `tools/verify/pin-native.ts` puts in size and SHA-256
from the files themselves, after a look at the header of each.

What is linked in is the group `native-port` of `licence-sources.json`, with the
systems of each part in `systems`. The lists come from the link maps of both
programs; everything else that the files for macOS use belongs to macOS. `stage-program.ts`
stops for a system without a list. These archives come on top of those above:

| Part | Archive | Bytes |
|---|---|---:|
| proxy-libintl `33934de0` | `proxy-libintl-33934de09af6.tar.gz` | 13,064 |
| Windows only: mingw-w64 12.0.0, with winpthreads | `mingw-w64_12.0.0.orig.tar.bz2` | 10,474,283 |
| Windows only: mingw-w64, changes by Debian | `mingw-w64_12.0.0-5.debian.tar.xz` | 162,596 |
| Windows only: GCC for Windows, changes by Debian | `gcc-mingw-w64_27.tar.xz` | 36,248 |

pcre2 and the changes by Debian to glibc are not in these files.

### Files from `ad5m-decomp`

The build of the root file system comes from ten files of that repository
(commit `d39b115e`), which has no licence file. The owner put these ten, and
nothing else of it, under GPL-2.0-or-later. The build needs three of them, now in
`tools/rootfs`: `stage-opt.sh`, `buildroot_defconfig` and a line in
`busybox.fragment`. Only `optee.sh` fetches from `ad5m-decomp`, and those files are
in the source archive of OP-TEE. `stage` refuses any other build script that does it.

They hold no vendor code. The script for the libraries in `/opt` has facts from
the vendor's binaries: library versions, install paths, compiler flags, sonames,
and that `sio` is named `ssio` and `emit` `io_emit` in socket.io. The Buildroot
configuration has the processor, the C library type and the serial port.

### The C library

`tools/rootfs/stage-base.sh` builds glibc 2.25 from the listed archive, commit
`a0408ec5`, the end of the stable branch. The programs are linked against the
toolchain's 2.21, whose shared libraries are not in the pack.

The packs of v0.1.0 have the 2.21 of `gcc-linaro-5.3.1-2016.05` as a binary.
Its source, commit `a68cafa1` by Linaro's own record, stays in that release.

### Open before anything is published

Nothing.

The copyright holder of this repository is Marcel W. Wysocki, by the owner's
answer of 2026-12-23.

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
| klipper | 0.11.0 | GPL-3.0-or-later | 3,231,744 | [klipper-e02b72560206.tar.gz](https://github.com/Klipper3d/klipper/archive/e02b725602067a2cd098a62be9a4bb10fc74a9bd.tar.gz) | 20,034,555 | licence text with copyright notices; complete source with patches and build scripts |
| openssl-1.0.2d | 1.0.2d | OpenSSL | 2,162,688 | [openssl-1.0.2d.tar.gz](https://www.openssl.org/source/old/1.0.2/openssl-1.0.2d.tar.gz) | 5,295,447 | licence text with copyright notices; acknowledgement in advertising that names its features |
| wpa_supplicant | 2.12 | BSD-3-Clause | 1,994,752 | [wpa_supplicant-2.12.tar.gz](http://w1.fi/releases/wpa_supplicant-2.12.tar.gz) | 4,247,413 | licence text with copyright notices |
| glibc | 2.25-a0408ec5 | LGPL-2.1-or-later AND GPL-2.0-or-later | 1,884,160 | [glibc-a0408ec51ea8.tar.gz](https://github.com/bminor/glibc/archive/a0408ec51ea862dda102482036c401d2e707e20b.tar.gz) | 28,193,321 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| openssl-1.1.1w | 1.1.1w | OpenSSL | 1,835,008 | [openssl-1.1.1w.tar.gz](https://www.openssl.org/source/old/1.1.1/openssl-1.1.1w.tar.gz) | 9,893,384 | licence text with copyright notices; acknowledgement in advertising that names its features |
| sqlite | 3.53.4 | blessing | 1,449,984 | [sqlite-autoconf-3530400.tar.gz](https://www.sqlite.org/2026/sqlite-autoconf-3530400.tar.gz) | 3,283,177 | nothing |
| util-linux | 2.41.5 | GPL-2.0-or-later AND BSD-4-Clause AND LGPL-2.1-or-later AND BSD-3-Clause AND BSD-2-Clause AND ISC AND MIT | 1,347,584 | [util-linux-2.41.5.tar.xz](https://cdn.kernel.org/pub/linux/utils/util-linux/v2.41/util-linux-2.41.5.tar.xz) | 9,474,992 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file); acknowledgement in advertising that names its features |
| e2fsprogs | 1.47.4 | GPL-2.0-only AND MIT-advertising | 1,241,088 | [e2fsprogs-1.47.4.tar.xz](https://cdn.kernel.org/pub/linux/kernel/people/tytso/e2fsprogs/v1.47.4/e2fsprogs-1.47.4.tar.xz) | 7,337,236 | licence text with copyright notices; complete source with patches and build scripts; acknowledgement in advertising that names its features |
| pycparser | 2.21 | BSD-3-Clause | 1,130,496 | [pycparser-2.21.tar.gz](https://files.pythonhosted.org/packages/5e/0b/95d387f5f4433cb0f53ff7ad859bd2c6051051cebbb564f139a999ab46de/pycparser-2.21.tar.gz) | 170,877 | licence text with copyright notices |
| hostapd | 2.12 | BSD-3-Clause | 1,040,384 | [hostapd-2.12.tar.gz](http://w1.fi/releases/hostapd-2.12.tar.gz) | 3,037,984 | licence text with copyright notices |
| jinja2 | 3.1.2 | BSD-3-Clause | 1,032,192 | [Jinja2-3.1.2.tar.gz](https://files.pythonhosted.org/packages/7a/ff/75c28576a1d900e87eb6335b063fab47a8ef3c8b4d88524c4bf78f670cce/Jinja2-3.1.2.tar.gz) | 268,239 | licence text with copyright notices |
| busybox | 1.38.0 | GPL-2.0-only AND bzip2-1.0.6 | 892,928 | [busybox-1.38.0.tar.bz2](https://www.busybox.net/downloads/busybox-1.38.0.tar.bz2) | 2,695,723 | licence text with copyright notices; complete source with patches and build scripts |
| libnl | 3.12.0 | LGPL-2.1-or-later | 872,448 | [libnl-3.12.0.tar.gz](https://github.com/thom311/libnl/releases/download/libnl3_12_0/libnl-3.12.0.tar.gz) | 1,191,546 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| gcc-runtime | 4.9-2017.01 | GPL-3.0-or-later WITH GCC-exception-3.1 | 815,104 | [gcc-linaro-4.9-2017.01-0b32d70b.tar.gz](https://github.com/gcc-mirror/gcc/archive/0b32d70b0a0eb5954e6b925d2b96f68ad7e930cf.tar.gz) | 105,886,705 | licence text with copyright notices; complete source with patches and build scripts |
| cffi | 1.15.1 | MIT | 806,912 | [cffi-1.15.1.tar.gz](https://files.pythonhosted.org/packages/2b/a8/050ab4f0c3d4c1b8aaa805f70e26e84d0e27004907c5b8ecc1d31815f92a/cffi-1.15.1.tar.gz) | 508,501 | licence text with copyright notices |
| bash | 5.2.37 | GPL-3.0-or-later | 778,240 | [bash-5.2.37.tar.gz](https://ftp.gnu.org/gnu/bash/bash-5.2.37.tar.gz) | 11,128,314 | licence text with copyright notices; complete source with patches and build scripts |
| u-boot | 2018.05-fc662c13f3fd | GPL-2.0-only; contains files under GPL-2.0-or-later, LGPL code of uClibc and XySSL (LGPL-2.1-or-later, LGPL-2.1-only), include/bcd.h (LGPL-2.0-or-later), zlib (Zlib), xyzModem and CRC-16 of eCos (eCos-2.0), IP checksum of FreeBSD, headers of Android, OP-TEE and libfdt (BSD-2-Clause), include/elf.h (BSD-3-Clause), include/bzlib.h (bzip2-1.0.6), include/miiphy.h (GPL-2.0-only OR IBM-pibs), SLRE (Beerware), LZMA decoder and malloc interface (public domain) | 745,472 | u-boot-2018.05-fc662c13f3fd-cut.tar.bz2, made from [uboot-src.zip](https://codeload.github.com/CamelShoko/longan-t113-u-boot-2018/zip/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576) | 14,250,701 | licence text with copyright notices; complete source with patches and build scripts |
| socketio | 1.6.1 | MIT; contains websocketpp (BSD-3-Clause), rapidjson (MIT), Boost.Asio (BSL-1.0) | 704,512 | [socket.io-client-cpp-1.6.1.tar.gz](https://github.com/socketio/socket.io-client-cpp/archive/refs/tags/1.6.1.tar.gz) | 72,627 | licence text with copyright notices |
| pyserial | 3.5 | BSD-3-Clause | 684,032 | [pyserial-3.5.tar.gz](https://files.pythonhosted.org/packages/1e/7d/ae3f0a63f41e4d2f6cb66a5b57197850f919f59e558159a4dd3a818f5082/pyserial-3.5.tar.gz) | 159,125 | licence text with copyright notices |
| x264 | 20170101-2245-stable | GPL-2.0-or-later | 606,208 | [x264-snapshot-20170101-2245-stable.tar.bz2](https://download.videolan.org/pub/videolan/x264/snapshots/x264-snapshot-20170101-2245-stable.tar.bz2) | 733,605 | licence text with copyright notices; complete source with patches and build scripts |
| optee | 3.7.0-ad5m-decomp-ae6640a3 | BSD-2-Clause AND BSD-3-Clause AND Apache-2.0 AND ISC AND MIT-CMU AND GPL-2.0-or-later; contains buffer allocator lib/libutils/isoc/bget.c (public domain) | 589,824 | optee-3.7.0-ad5m-decomp-ae6640a3.tar.bz2, made from [optee-src.tar.gz](https://codeload.github.com/OP-TEE/optee_os/tar.gz/a2fa5018cb595a9cd9ab62e82c7485ca57a62084) | 4,610,345 | licence text with copyright notices; complete source with patches and build scripts; NOTICE file if there is one; note of changes |
| ca-certificates | 20260816+nmu1 | GPL-2.0-or-later AND MPL-2.0 | 512,000 | [ca-certificates_20260816+nmu1.tar.xz](https://snapshot.debian.org/archive/debian/20261020T202723Z/pool/main/c/ca-certificates/ca-certificates_20260816+nmu1.tar.xz) | 271,776 | licence text with copyright notices; complete source with patches and build scripts |
| greenlet | 1.1.2 | MIT AND Python-2.0 | 368,640 | [greenlet-1.1.2.tar.gz](https://files.pythonhosted.org/packages/0c/10/754e21b5bea89d0e73f99d60c83754df7cc64db74f47d98ab187669ce341/greenlet-1.1.2.tar.gz) | 91,224 | licence text with copyright notices |
| curl | 7.55.1 | curl | 356,352 | [curl-7.55.1.tar.gz](https://curl.se/download/curl-7.55.1.tar.gz) | 3,736,406 | licence text with copyright notices |
| tslib | 1.12 | LGPL-2.1-or-later | 311,296 | [tslib-1.12.tar.xz](https://github.com/libts/tslib/releases/download/1.12/tslib-1.12.tar.xz) | 329,120 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| buildroot | 2026.08.2 | GPL-2.0-or-later | 282,624 | [buildroot-2026.08.2.tar.gz](https://gitlab.com/buildroot.org/buildroot/-/archive/2026.08.2/buildroot-2026.08.2.tar.gz) | 7,296,091 | licence text with copyright notices; complete source with patches and build scripts |
| iproute2 | 7.1.0 | GPL-2.0-or-later | 180,224 | [iproute2-7.1.0.tar.xz](https://cdn.kernel.org/pub/linux/utils/net/iproute2/iproute2-7.1.0.tar.xz) | 964,700 | licence text with copyright notices; complete source with patches and build scripts |
| mjpg-streamer | 310b29f4a94c | GPL-2.0-only | 122,880 | [mjpg-streamer-310b29f4a94c.tar.gz](https://github.com/jacksonliam/mjpg-streamer/archive/310b29f4a94c46652b20c4b7b6e5cf24e532af39.tar.gz) | 711,738 | licence text with copyright notices; complete source with patches and build scripts |
| kmod | 34.2 | LGPL-2.1-or-later | 110,592 | [kmod-34.2.tar.xz](https://cdn.kernel.org/pub/linux/utils/kernel/kmod/kmod-34.2.tar.xz) | 443,748 | licence text with copyright notices; complete source with patches and build scripts; library stays replaceable (it is a shared file) |
| tinyalsa | 2.0.0 | BSD-3-Clause | 98,304 | [tinyalsa-2.0.0.tar.gz](https://github.com/tinyalsa/tinyalsa/archive/v2.0.0/tinyalsa-2.0.0.tar.gz) | 97,553 | licence text with copyright notices |
| boost | 1.58.0 | BSL-1.0 | 86,016 | [boost_1_58_0.tar.bz2](https://archives.boost.io/release/1.58.0/source/boost_1_58_0.tar.bz2) | 70,394,057 | licence text with copyright notices |
| libzlib | 1.4 | Zlib | 86,016 | [zlib-1.4.tar.xz](https://www.zlib.net/zlib-1.4.tar.xz) | 1,320,316 | nothing |
| ad5m-emulator | in-tree | GPL-2.0-or-later | 73,728 | this repository | | licence text with copyright notices; complete source with patches and build scripts |
| markupsafe | 2.1.2 | BSD-3-Clause | 73,728 | [MarkupSafe-2.1.2.tar.gz](https://files.pythonhosted.org/packages/95/7e/68018b70268fb4a2a605e2be44ab7b4dd7ce7808adae6c5ef32e34f4b55a/MarkupSafe-2.1.2.tar.gz) | 19,080 | licence text with copyright notices |
| uboot-tools | 2026.07 | GPL-2.0-only AND Zlib | 53,248 | [u-boot-2026.07.tar.bz2](https://ftp.denx.de/pub/u-boot/u-boot-2026.07.tar.bz2) | 35,029,463 | licence text with copyright notices; complete source with patches and build scripts |
| libffi | 3.4.4 | MIT | 45,056 | [libffi-3.4.4.tar.gz](https://github.com/libffi/libffi/releases/download/v3.4.4/libffi-3.4.4.tar.gz) | 1,362,394 | licence text with copyright notices |
| ad5m-loader | in-tree | GPL-2.0-or-later | 20,480 | this repository | | licence text with copyright notices; complete source with patches and build scripts |
| websocketpp | ac5d7ea5af97 | BSD-3-Clause | 8,192 | [websocketpp-ac5d7ea5af97.tar.gz](https://github.com/zaphoyd/websocketpp/archive/ac5d7ea5af9734de965688b54a7860259887b537.tar.gz) | 643,415 | licence text with copyright notices |
| rapidjson | a36110e11874 | MIT | 4,096 | [rapidjson-a36110e11874.tar.gz](https://github.com/Tencent/rapidjson/archive/a36110e11874bcf35af854940e0ce910c19a8b49.tar.gz) | 583,149 | licence text with copyright notices |
| zlib | 1.3.1 | Zlib | 4,096 | [zlib-1.3.1.tar.gz](https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz) | 1,512,791 | nothing |
| ext4 and FAT32 structures | | generated | 7,262,720 | this repository | | nothing |
| partition tables, environment, identity files | | generated | 25,088 | this repository | | nothing |

Source archives to offer: 21 files, 503,058,584 bytes; not downloaded or without SHA-256: none.
