# Provenance ledger

Append only. Reversals get their own row.

| Date | Owner | Change | Reason | Evidence and verification |
|---|---|---|---|---|
| 2026-12-22 | Marcel W. Wysocki | Project started on QEMU 11.2.0 with an overlay in `hw/arm/ad5m` | Latest release, no vendored QEMU tree | `scripts/build-native.sh` links `qemu-system-arm` with the `ad5m_twin_region` symbol; tarball SHA-256 in `qemu/VERSION` |
| 2026-12-22 | Marcel W. Wysocki | Vendor files come from FlashForge's server when the browser may read it, else from the public archive or a local file | Owner request: use the servers that hold the update images | `curl` with an `Origin` header: FlashForge 206 without CORS headers, preflight 403; archive 206 with `access-control-allow-origin: *` |
| 2026-12-22 | Marcel W. Wysocki | Photo comparison added as acceptance for the 3D printer | Owner request: as close to the real printer as possible | Not verified yet |
| 2026-12-22 | Marcel W. Wysocki | Recipe extents change from 4 KiB blocks to 512-byte sectors | p2 to p7 are 2 KiB off a 4 KiB boundary, so vendor files landed in the base pack | OTA 5.1.9 blocks found on the disk: 1,605 at phase 0, 22,297 at phase 2,048; `firmwareExe` 0 of 2,390 before the change |
| 2026-12-22 | Marcel W. Wysocki | `maci0/ff5adm-fw-archive` confirmed as the automatic source for the firmware package; no relay | FlashForge's server cannot be read by page scripts | Owner decision; access checks in the row on vendor file sources above |
| 2026-12-22 | Marcel W. Wysocki | N32G455 models merged; gate G3 passed | Both stock MCU images run unmodified and answer Klipper | `uv run tests/mcu/test_mcu.py -v`: 12/12 on two separate runs, native build of `feat/mcu` at `4753a63`; images match the control package of OTA 5.1.9 by SHA-256 |
| 2026-12-22 | Marcel W. Wysocki | Register tables rebuilt from explicit symbols; lookup by core and address instead of region name | The old tables listed constants as registers, and the machine names its regions differently from the synthetic backend | BSP kernel headers, N32G45x SDK at `6e6de862c0dd`; `bun test web/src/panels/regs.test.ts` fails on the old JSON and passes on the new; 12 N32 offsets match compiled `offsetof` |
| 2026-12-22 | Marcel W. Wysocki | The build writes `site-files.json`; G8 downloads, compares and scans every listed file | G8 read only `index.html` | `bun test tools/verify/site-files.test.ts`; with a key marker planted in `assets/a.js` the old script printed PASS, the new one FAIL |
| 2026-12-22 | Marcel W. Wysocki | `coi-sw.js` adds isolation headers; Playwright runs under `/ad5m-emulator/` on a server without them | Pages cannot send COOP or COEP | `bun run --cwd tests/e2e test`: 12 passed, 3 fixme |
| 2026-12-22 | Marcel W. Wysocki | Input toggles follow the backend; thermal chart scale; CoreXY motor labels | Defects seen in a screenshot of `panels.html` | e2e test "input toggles show the backend state"; second screenshot |
| 2026-12-22 | Marcel W. Wysocki | Recorded first and last states compared with the live run | The earlier check only printed numbers | `bun test tools/bridge`: 46 fields equal; `timeRatio` is excluded, it depends on the wall clock |
| 2026-12-22 | Marcel W. Wysocki | Workflows pinned to current action releases, with file list check and scan before upload | First public deployment | actionlint 1.7.12 exit 0; build, unit test and scan commands pass in a clean clone; not yet run on GitHub |
