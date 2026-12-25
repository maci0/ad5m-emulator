# Agent rules for ad5m-emulator

Read [docs/PLAN.md](docs/PLAN.md) first. It assigns file ownership; stay inside your workstream's files.

- **No attribution.** No AI, model, tool or `Co-Authored-By` text in commits, code, docs or PRs.
- **No vendor binaries.** FlashForge, Allwinner and NetEase files never enter git, a build artifact or the published site. Read them from the paths in PLAN.md and keep extracts in `.scratch/`. The browser fetches the official OTA from the public archive at run time. One exception, approved by the owner: the site has the unchanged Forge-X 1.4.2 package, which holds a few files of FlashForge (row of 2026-12-25 in [docs/provenance.md](docs/provenance.md)). It is neither in git nor in a release of ours, and no other file or version is covered.
- **No personal data.** `golden.img.gz` and `forge-x-*.img.gz` come from a real printer. Use them only for local comparison. Never copy their `/data`, Wi-Fi settings, keys, serials or MACs into fixtures.
- Interfaces are `qemu/overlay/include/hw/ad5m/*.h` and `web/src/twin/backend.ts`. Do not change them on a feature branch; report the needed change in your final message.
- Model what the driver or firmware actually reads. Take register layouts from the BSP kernel source, the stock DTS and `ad5m-decomp`, and cite the source file in a comment. If behaviour is guessed, say so in the comment and return latched values.
- A register-only stub is flagged as a stub in the MMIO table. Never present it as a working device.
- Keep scratch work in `.scratch/`. Cap builds with `JOBS=8`. Never stress the host. Stop only processes you started, by exact PID.
- Bound every wait. A check should finish in about a minute; split longer ones into independent parts run in parallel.
- Commit small, working steps on your own branch. Do not push, merge to main, rebase shared branches, or touch other worktrees.
- Writing style: short, factual, no em dashes, no filler, no exclamation marks. Comments state contracts and sources, not narration.
- QEMU C follows QEMU style (4 spaces, 80 columns, qdev/QOM, `REG32`/`FIELD`, `vmstate` for every device). New files are GPL-2.0-or-later.
- Scripts and tests are TypeScript, run with Bun, or shell; no Python. The exceptions: `web/src/scene/model/build_printer.py` (runs in Blender); `tests/plant/guest_relay.py`, `tests/soc/klippy_query.py` and `tests/usb/guest_capture.py`, and the Python that tests type into the printer's shell (run in the printer); the scripts of `ad5m-decomp` that `tools/bootchain/build.sh` calls; the Python that Klipper and the builds of QEMU, OP-TEE and the base system need themselves. Ask before you add another.
- TypeScript is strict. No `any`, no `eval`, no CDN scripts.
