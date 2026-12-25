"""The notices that licences.py finds in the head of a source file."""

import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/bootchain/own"))
import licences

# Head of core/arch/arm/include/kernel/unwind.h of optee_os 3.7.0.
CMU = """/*-
 * Copyright (c) 2015, Linaro Limited
 * Copyright (c) 1991,1990 Carnegie Mellon University
 * All Rights Reserved.
 *
 * Permission to use, copy, modify and distribute this software and its
 * documentation is hereby granted, provided that both the copyright
 * notice and this permission notice appear in all copies of the
 * software, derivative works or modified versions, and any portions
 * thereof, and that both notices appear in supporting documentation.
 */
"""


class Notices(unittest.TestCase):
    def of(self, text: str) -> str:
        with tempfile.TemporaryDirectory() as d:
            (path := Path(d) / "file.h").write_text(text)
            return licences.licence(path)

    def test_the_notice_of_carnegie_mellon_is_mit_cmu(self) -> None:
        self.assertEqual(self.of(CMU), "MIT-CMU")

    def test_a_notice_that_is_not_known_stops_with_the_name_of_the_file(self) -> None:
        for sign in (
            "Permission to use, copy\n * and sell this is granted",
            "Copyright (c) 1990 Somebody. All rights\n * reserved.",
            "SPDX-FileCopyrightText: Somebody",
        ):
            with self.subTest(sign), self.assertRaisesRegex(SystemExit, r"file\.h: unknown notice"):
                self.of(f"/*\n * {sign}\n */\n")

    def test_a_file_of_zlib_that_points_to_its_notice(self) -> None:
        text = "/*\n * See zlib.h for conditions of\n * distribution and use.\n */\n"
        self.assertEqual(self.of(text), "Zlib")

    def test_no_notice_is_said_only_without_any(self) -> None:
        text = "/* Copyright (C) 1991, 1992  Linus Torvalds */\nint x;\n"
        self.assertEqual(self.of(text), licences.NO_NOTICE)


class Included(unittest.TestCase):
    def test_a_c_file_that_another_one_includes_is_listed(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            tree = Path(d)
            (tree / "lib").mkdir()
            for name in ("a.c", "part.c", "a.h"):
                (tree / "lib" / name).write_text("")
            (tree / "lib/.a.o.cmd").write_text(
                "cmd_lib/a.o := gcc -c -o lib/a.o lib/a.c\n"
                "deps_lib/a.o := \\\n  lib/a.h \\\n  lib/part.c \\\n"
            )
            self.assertEqual(licences.included(tree, ["lib/a.c"]), ["lib/a.h", "lib/part.c"])


if __name__ == "__main__":
    unittest.main()
