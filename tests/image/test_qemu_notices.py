"""The list of notices in the files of a QEMU build."""

import hashlib
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/image"))
import qemu_notices

MIT = """\
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software. IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR OTHER DEALINGS
 * IN THE SOFTWARE.
"""
BSD = """\
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 * EVEN IF ADVISED OF THE POSSIBILITY OF
 * SUCH DAMAGE.
"""
FILES = {
    "a.c": f"/*\n * A\n *\n * Copyright (c) 2003 Some Body\n *\n{MIT} *\n * How it works.\n */\nint a;\n",
    "b.c": f"/*\n * Copyright (c) 1991, 1993\n *\tThe Regents\n *\n{BSD} */\n",
    "gnu.c": "/* This work is licensed under the terms of the GNU GPL, version 2. Copyright 2001 G */\n",
    "none.h": "#define NONE 1\n",
    "short.c": "// SPDX-License-Identifier: MIT\n// Copyright (c) 2024 Short\nint s;\n",
}


class Notices(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tree = Path(tmp.name)
        for name, text in FILES.items():
            (self.tree / name).write_text(text)
        (self.tree / "program").write_bytes(b"x")

    def text(self, *names: str) -> str:
        return qemu_notices.text_of(self.tree, list(names), "Title", [self.tree / "program"])

    def test_each_text_once_with_its_holders_and_files(self) -> None:
        text = self.text(*FILES)
        self.assertIn("3 of the\n5 files", text)
        self.assertIn(f"program {hashlib.sha256(b'x').hexdigest()}", text)
        self.assertEqual(text.count("Permission is hereby granted"), 1)
        # The file with the SPDX name alone is under the text of the others.
        self.assertIn("1. MIT, 2 files", text)
        self.assertIn("Copyright (c) 2024 Short\n    short.c", text)
        self.assertIn("2. BSD-2-Clause, 1 file\n", text)
        self.assertIn("Copyright (c) 1991, 1993 The Regents\n    b.c", text)
        for absent in ("How it works", "gnu.c", "none.h"):
            self.assertNotIn(absent, text)

    def test_two_texts_in_one_file(self) -> None:
        (self.tree / "two.c").write_text(FILES["a.c"] + FILES["b.c"])
        text = self.text("two.c")
        self.assertIn("BSD-2-Clause, 1 file\n", text)
        self.assertIn("MIT, 1 file\n", text)

    def test_what_stops_it(self) -> None:
        cases = {
            "unknown": "/* Permission to use this for anything but profit. */\n",
            "no end": "/*\n * Permission is hereby granted, free of charge, to all.\n */\n",
            "no text": "/* SPDX-License-Identifier: Zlib */\n",
        }
        for what, content in cases.items():
            (self.tree / "odd.c").write_text(content)
            with self.subTest(what), self.assertRaisesRegex((SystemExit, ValueError), rf"odd\.c.*{what}"):
                self.text("a.c", "odd.c")
        with self.assertRaises(OSError):
            self.text("a.c", "gone.c")

    def test_files_of_the_targets_only(self) -> None:
        ninja = self.tree / "bin/ninja"
        ninja.parent.mkdir()
        deps = "p/a.c.o: #deps 3, deps mtime 1 (VALID)\n    ../src/a.c\n    /src/include/../b.h\n    qapi/made.h\n    /usr/include/stdio.h\n    ../../.scratch/qemu-11.2.0/include/mac.h\n\np/new.c.o: #deps 1, deps mtime 1 (VALID)\n    /home/x/qemu/overlay/hw/new.c\n\np/test.c.o: #deps 1, deps mtime 1 (VALID)\n    ../src/test.c\n"
        inputs = "p/a.c.o\np/new.c.o\n../src/gdb-xml/arm.xml\n../src/a.c\n"
        ninja.write_text(f"#!/bin/sh\ncase $4 in deps) printf '%s' '{deps}';; *) printf '%s' \"$INPUTS\";; esac\n")
        ninja.chmod(0o755)
        path = os.environ["PATH"]
        self.addCleanup(os.environ.update, PATH=path)
        os.environ.update(PATH=f"{ninja.parent}:{path}", INPUTS=inputs)
        self.addCleanup(os.environ.pop, "INPUTS")
        self.assertEqual(qemu_notices.compiled(self.tree, ["qemu"]), ["a.c", "b.h", "gdb-xml/arm.xml", "hw/new.c", "include/mac.h"])
        os.environ["INPUTS"] = inputs + "p/later.c.o\n"
        with self.assertRaisesRegex(ValueError, "no record of 1 objects, first p/later.c.o"):
            qemu_notices.compiled(self.tree, ["qemu"])


if __name__ == "__main__":
    unittest.main()
