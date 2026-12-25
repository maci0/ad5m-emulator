#!/usr/bin/env python3
"""The clock of the Cortex-A7 cores sets how long an instruction takes.

At 1008 MHz it is what -icount says, at another clock a part or a multiple of
it, as the PLL in the CCU says. QEMU selects the binary.
SPDX-License-Identifier: GPL-2.0-or-later
"""

import unittest

from test_repeat import Repeat, wait

# rate.S
RATE = bytes.fromhex(
    """
    78809fe5 78909fe5 7ca08fe2 0100dae4 000050e3 1700000a 001098e5 010040e2
    1014cfe7 001088e5 58209fe5 6ff07ff5 0e4f55ec 012052e2 fdffff1a 6ff07ff5
    0e6f57ec 044046e0 0830a0e3 644ea0e1 0f0004e2 0a0050e3 30008032 57008022
    000089e5 013053e2 f7ffff1a 2000a0e3 000089e5 e4ffffea 03f020e3 fdffffea
    00100002 000c5002 002d3101 2a2e3032 3436383a 0c2a0000
    """
)
CLOCKS = 1008, 1104, 1152, 1200, 1248, 1296, 1344, 1392, 288, 1008
INSTRUCTIONS = 40_000_001


class Rate(Repeat):
    # Those of the parent run in test_repeat.py.
    test_the_clock_of_the_host = test_a_save = test_pauses = None

    def ticks(self, text: str) -> list[int]:
        return [int(word, 16) for word in text.split()]

    def test_time_follows_the_clock(self) -> None:
        run = self.start("rate", "-kernel", self.file("rate", RATE))
        wait("all clocks", lambda: len(run.text()) == 9 * len(CLOCKS))
        for clock, ticks in zip(CLOCKS, self.ticks(run.text()), strict=True):
            # 24 ticks in 1000 ns; the reads around the loop are the slack.
            want = INSTRUCTIONS * 1008 / clock * 24 / 1000
            self.assertAlmostEqual(ticks, want, delta=2, msg=f"{clock} MHz")

    def test_a_save_at_another_clock(self) -> None:
        """The rest of a division and the rate are part of the machine."""
        load = f"loader,file={self.file('rate', RATE)},addr=0x41000000,cpu-num=0"
        whole = self.start("whole", "-device", load)
        first = self.start("first", "-device", load)
        # In the loop at 1104 MHz, which leaves a rest at nearly every stop.
        wait("the first clock", lambda: len(first.text()) >= 9)
        first.ask("stop")
        self.assertLess(len(first.text()), 9 * len(CLOCKS), "saved too late")
        state = f"file:{self.tmp}/state"
        first.ask("migrate", uri=state)
        wait("the save", lambda: first.ask("query-migrate").get("status")
             == "completed")
        second = self.start("second", "-incoming", state)
        wait("the load", lambda: second.ask("query-status")["status"]
             != "inmigrate")
        second.ask("cont")
        wait("all clocks", lambda: len(whole.text()) == 9 * len(CLOCKS) ==
             len(first.text()) + len(second.text()))
        self.assertEqual(first.text() + second.text(), whole.text())


if __name__ == "__main__":
    unittest.main()
