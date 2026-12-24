"""What full_stack.py says about a run that did not reach its end, and the tools it takes."""
import pathlib
import subprocess
import sys

import pytest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import full_stack
from full_stack import unfinished


def test_a_run_that_reached_its_end_has_no_fault() -> None:
    assert unfinished(900.2, 900, None) == []


def test_a_run_cut_off_by_the_wall_limit_is_a_fault() -> None:
    assert unfinished(660, 900, None) == ["cut off by --limit at 660.0 of 900.0 s"]


def test_a_machine_that_ended_by_itself_is_a_fault() -> None:
    assert unfinished(901, 900, 1) == ["QEMU ended by itself at 901.0 s, exit 1"]


def test_qemu_img_is_the_one_beside_qemu(tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch) -> None:
    tool = tmp_path / "qemu-img"
    tool.write_text("#!/bin/sh\nexit 7\n")
    tool.chmod(0o755)
    monkeypatch.setenv("PATH", "")
    with pytest.raises(subprocess.CalledProcessError, match="status 7"):
        full_stack.save_log(tool, tmp_path / "disk.qcow2", tmp_path)
    monkeypatch.setattr(sys, "argv", ["full_stack.py", "--qemu", str(tmp_path / "qemu-system-arm"),
        "--kernel", "k", "--dtb", "d", "--disk", "disk", "--mcus", "m", "--iap", "i", "--out", str(tmp_path / "out")])
    with pytest.raises(subprocess.CalledProcessError, match="status 7"):
        full_stack.main()
