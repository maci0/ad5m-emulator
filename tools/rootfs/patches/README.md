# Patches and findings for ad5m-decomp

`ad5m-decomp/` applies to commit `d39b115e` of
<https://github.com/maci0/ad5m-decomp>. `build.sh` applies it to its own clone.

`0001-build-stock-opt-libs.patch` changes `tools/build/build-stock-opt-libs.sh`:

| Change | Reason |
|---|---|
| `SOURCES_LOCK` with a SHA-256 per archive | Downloads were used without a check. |
| `QT_SRC_DIR` can be set | The `third_party/qt` submodule is Qt 4.8.7 (`0a2f2382`), not 4.8.6. |
| `-qt-gfx-transformed` | `env.cfg` in the OTA sets `QWS_DISPLAY=transformed:rot0:LinuxFB`. |
| `-no-feature-CURSOR`, depth `generic` | The factory QtGui has no cursor code and has the generic depth. With a cursor, a pointer is drawn on the touch screen. `-D QT_NO_CURSOR` would change Qt's build key. |
| Build and install the Qt plugins | Stock has the image format and bearer plugins. |
| `-rdynamic` for `mjpg_streamer` | `input_uvc.so` takes `parse_resolution_opt` from it. Without it the server exits on `-r 1280x720`, which firmwareExe passes. |
| Build the `ffmpeg` program | firmwareExe runs `/opt/ffmpeg-4.0.2/bin/ffmpeg`. |

Findings that need a change upstream, not patched here:

- `releases.linaro.org` answers every download with an HTML page and status
  200. `docs/REBUILDING-FROM-SOURCE.md` still links it. Working mirrors with the
  same hashes are in `sources.tsv`.
- `rootfs-overlay/opt/config/printer.base.cfg` (74 % of its lines),
  `printer-pro.cfg` (57 %) and the macros in `printer.cfg` match the factory
  files. They are not used here.
- `rootfs-overlay/etc/hostname` and the defconfig use the factory host name
  `kunos`.
- `rootfs-overlay/opt/config/Adventurer5M.json` has fields that firmwareExe
  does not read.
