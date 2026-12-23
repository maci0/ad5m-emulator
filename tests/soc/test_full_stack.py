"""What full_stack.py says about a run that did not reach its end."""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from full_stack import unfinished


def test_a_run_that_reached_its_end_has_no_fault() -> None:
    assert unfinished(900.2, 900, None) == []


def test_a_run_cut_off_by_the_wall_limit_is_a_fault() -> None:
    assert unfinished(660, 900, None) == ["cut off by --limit at 660.0 of 900.0 s"]


def test_a_machine_that_ended_by_itself_is_a_fault() -> None:
    assert unfinished(901, 900, 1) == ["QEMU ended by itself at 901.0 s, exit 1"]
