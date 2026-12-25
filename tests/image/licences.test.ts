// The component list, the data of the licence page and the notices of a QEMU build.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readMembers } from '../../tools/image/archives.ts';
import { duties, main as list, OURS, SOURCE } from '../../tools/image/component-list.ts';
import { Builder, cut, type Entry, HAND, notices, readJson } from '../../tools/image/licence-data.ts';
import { compiled, textOf } from '../../tools/image/qemu-notices.ts';
import { packageTar, sha256 } from './inputs.ts';

let dir: string;
const at = (name: string): string => join(dir, name);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-licences-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `use` with a network that gives `answer` to every request, and returns the addresses asked for. */
async function online(answer: string, use: () => Promise<unknown>): Promise<string[]> {
  const fetched = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => new Response(answer), { preconnect: () => {} }));
  const said = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await use();
    return fetched.mock.calls.map(([url]) => String(url));
  } finally {
    fetched.mockRestore();
    said.mockRestore();
  }
}

describe('component list', () => {
  test('duties', () => {
    for (const [spdx, needed] of [['GPL-3.0-or-later WITH GCC-exception-3.1', true], ['LGPL-2.1-only', true], ['GPL-2.0-or-later AND MPL-2.0', true], ['BSD-3-Clause', false], ['Zlib', false]] as const) {
      expect(duties('x', spdx).includes(SOURCE), spdx).toBe(needed);
    }
    expect(duties('x', 'LGPL-2.1-only').join(' ')).toContain('library stays');
    expect(duties('x', 'GPL-2.0-only').join(' ')).not.toContain('library stays');
    expect(duties('u-boot', 'GPL-2.0-only', ['uClibc (LGPL-2.1-or-later)']).join(' ')).not.toContain('library stays');
    expect(duties('qt', 'LGPL-2.1-only', ['FreeType (FTL)']).join(' ')).toContain('FreeType');
    expect(() => duties('x', 'Proprietary')).toThrow('no rule');
    expect(() => duties('x', 'MIT', ['thing (Unknown)'])).toThrow('no rule');
  });

  test('collecting fails without a source archive', async () => {
    mkdirSync(at('in'));
    const entry = { version: '1', spdx: 'GPL-2.0-only', source: { url: 'https://example.org/thing-1.tar', sha256: sha256('source') } };
    writeFileSync(at('components.json'), JSON.stringify({ components: { thing: entry }, patches: [] }));
    writeFileSync(at('sum.json'), JSON.stringify({ base_bytes_by_component: { thing: 1, ...Object.fromEntries(Object.keys(OURS).map((n) => [n, 0])) } }));
    const args = ['--summary', at('sum.json'), '--components', at('components.json'), '--sources', at('in'), '--collect'];
    const table = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(list([...args, at('a')])).rejects.toThrow(/lacks source .*thing-1\.tar/);
      writeFileSync(at('in/thing-1.tar'), 'source');
      expect(await list([...args, at('b')])).toBe(0);
      rmSync(at('in/thing-1.tar'));
      await online('source', async () => expect(await list([...args, at('c'), '--download', at('new')])).toBe(0));
    } finally {
      table.mockRestore();
    }
    for (const collected of ['b', 'c']) expect(readFileSync(at(`${collected}/thing-1.tar`), 'utf8')).toBe('source');
  });

  test('every listed component has a rule', () => {
    const { components } = readJson<{ components: Record<string, Entry> }>(join(import.meta.dir, '../../tools/rootfs/components.json'));
    const { boot } = readJson<{ boot: Record<string, Entry> }>(HAND);
    for (const [name, { spdx, contains }] of Object.entries({ ...components, ...boot })) expect(() => duties(name, spdx, contains), name).not.toThrow();
  });
});

describe('licence data', () => {
  test('copyright lines', () => {
    const text = `/*
 * Copyright (c) 1989, 1993
 *\tThe Regents of the University of California.  All rights reserved.
 * The above copyright notice and this 2001 text are not a holder.
 Everyone is permitted. Copyright (C) 1989, 1991 Free Software Foundation, Inc.
 Section 11 of the WIPO copyright treaty adopted on 20 December 1996, or
 notice of copyright, i.e., "Copyright (c) 2001,
 2002 Some Foundation; All Rights Reserved" are kept
 */`;
    expect(notices(text)).toEqual(['Copyright (c) 1989, 1993 The Regents of the University of California', 'Copyright (c) 2001, 2002 Some Foundation']);
    // In a named source file the foundation can be the holder.
    expect(notices(text, true)).toContain('Copyright (C) 1989, 1991 Free Software Foundation, Inc.');
    // A quote ends a notice, but not before the reserved name of a font.
    const plex = 'Copyright © 2017 IBM Corp. with Reserved Font Name "Plex"';
    expect(notices(`${plex}\nputs("Copyright 2001 Someone" x)`)).toEqual([plex, 'Copyright 2001 Someone']);
  });

  test('a text is cut and never empty', () => {
    const text = 'code\nfirst line\nsecond\nlast line\ncode\n';
    expect(cut(text, { from: 'first', to: 'last' }, 'x')).toBe('first line\nsecond\nlast line\n');
    expect(() => cut(text, { from: 'last', to: 'first' }, 'x')).toThrow('cannot find');
    expect(() => new Builder([]).text('LICENSE', '\n')).toThrow('too short');
  });

  test('an archive is checked', async () => {
    writeFileSync(at('a.tar'), 'x');
    const builder = new Builder([dir]);
    await expect(builder.archive({ url: 'https://example.org/a.tar', sha256: '0'.repeat(64) })).rejects.toThrow('expected');
    await expect(builder.archive({ url: 'https://example.org/b.tar', sha256: '0'.repeat(64) })).rejects.toThrow('not found');
  });

  test('a missing archive is downloaded and checked', async () => {
    const source = { url: 'https://example.org/v1.tar', file: 'a-1.tar', sha256: sha256('right') };
    const builder = new Builder([at('none')], at('new'));
    expect(await online('wrong', async () => expect(builder.archive(source)).rejects.toThrow('v1.tar: SHA-256'))).toEqual([source.url]);
    expect(readdirSync(at('new'))).toEqual([]);
    expect(await online('right', async () => expect(await builder.archive(source)).toBe(at('new/a-1.tar')))).toEqual([source.url]);
    expect(readFileSync(at('new/a-1.tar'), 'utf8')).toBe('right');
    // Made by a build script from another file: the address has not this one.
    await expect(builder.archive({ ...source, file: 'cut.tar', from: 'a-1.tar' })).rejects.toThrow('not found');
    await expect(builder.archive({ url: 'http://example.org/c.tar', sha256: '0'.repeat(64) })).rejects.toThrow('not https');
  });

  test('members of an archive are read below its top directory', async () => {
    writeFileSync(at('b.tar'), packageTar({ COPYING: 'right\r\n', 'sub/b.c': Buffer.from('\xa9', 'latin1'), 'sub/COPYING': 'other' }));
    expect(await readMembers(at('b.tar'), ['COPYING', 'sub/b.c'])).toEqual(new Map([['COPYING', 'right\n'], ['sub/b.c', '©']]));
    await expect(readMembers(at('b.tar'), ['COPYING', 'b.c'])).rejects.toThrow('b.tar: no b.c');
  });
});

test('another tar than that of GNU is named', async () => {
  const { PATH } = process.env;
  mkdirSync(at('bin'));
  try {
    process.env.PATH = at('bin');
    await expect(readMembers(at('a.tar'), ['COPYING'])).rejects.toThrow('GNU tar is needed to read source archives; tar in PATH is missing');
    writeFileSync(at('bin/tar'), '#!/bin/sh\necho "bsdtar 3.5.3 - libarchive 3.7.4"\n', { mode: 0o755 });
    await expect(readMembers(at('a.tar'), ['COPYING'])).rejects.toThrow('bin/tar: bsdtar 3.5.3');
  } finally {
    process.env.PATH = PATH;
  }
});

describe('notices of QEMU', () => {
  const MIT = ` * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software. IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR OTHER DEALINGS
 * IN THE SOFTWARE.
`;
  const BSD = ` * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 * EVEN IF ADVISED OF THE POSSIBILITY OF
 * SUCH DAMAGE.
`;
  const FILES = {
    'a.c': `/*\n * A\n *\n * Copyright (c) 2003 Some Body\n *\n${MIT} *\n * How it works.\n */\nint a;\n`,
    'b.c': `/*\n * Copyright (c) 1991, 1993\n *\tThe Regents\n *\n${BSD} */\n`,
    'gnu.c': '/* This work is licensed under the terms of the GNU GPL, version 2. Copyright 2001 G */\n',
    'none.h': '#define NONE 1\n',
    'short.c': '// SPDX-License-Identifier: MIT\n// Copyright (c) 2024 Short\nint s;\n',
  };
  beforeEach(() => {
    for (const [name, text] of Object.entries(FILES)) writeFileSync(at(name), text);
    writeFileSync(at('program'), 'x');
  });
  const of = (...names: string[]): string => textOf(dir, names, 'Title', [at('program')]);

  test('each text once, with its holders and files', () => {
    const text = of(...Object.keys(FILES));
    expect(text).toContain('3 of the\n5 files');
    expect(text).toContain(`program ${sha256('x')}`);
    expect(text.split('Permission is hereby granted')).toHaveLength(2);
    // The file with the SPDX name alone is under the text of the others.
    expect(text).toContain('1. MIT, 2 files');
    expect(text).toContain('Copyright (c) 2024 Short\n    short.c');
    expect(text).toContain('2. BSD-2-Clause, 1 file\n');
    expect(text).toContain('Copyright (c) 1991, 1993 The Regents\n    b.c');
    for (const absent of ['How it works', 'gnu.c', 'none.h']) expect(text).not.toContain(absent);
  });

  test('two texts in one file', () => {
    writeFileSync(at('two.c'), FILES['a.c'] + FILES['b.c']);
    const text = of('two.c');
    expect(text).toContain('BSD-2-Clause, 1 file\n');
    expect(text).toContain('MIT, 1 file\n');
  });

  for (const [what, content] of [
    ['unknown', '/* Permission to use this for anything but profit. */\n'],
    ['no end', '/*\n * Permission is hereby granted, free of charge, to all.\n */\n'],
    ['no text', '/* SPDX-License-Identifier: Zlib */\n'],
  ] as const) {
    test(`a file stops it: ${what}`, () => {
      writeFileSync(at('odd.c'), content);
      expect(() => of('a.c', 'odd.c')).toThrow(new RegExp(`odd\\.c.*${what}`));
    });
  }

  test('a file that is not there stops it', () => {
    expect(() => of('a.c', 'gone.c')).toThrow('ENOENT');
  });

  test('files of the targets only', () => {
    const deps = `p/a.c.o: #deps 3, deps mtime 1 (VALID)
    ../src/a.c
    /src/include/../b.h
    qapi/made.h
    /usr/include/stdio.h
    ../../.scratch/qemu-11.2.0/include/mac.h

p/new.c.o: #deps 1, deps mtime 1 (VALID)
    /home/x/qemu/overlay/hw/new.c

p/test.c.o: #deps 1, deps mtime 1 (VALID)
    ../src/test.c
`;
    const inputs = 'p/a.c.o\np/new.c.o\n../src/gdb-xml/arm.xml\n../src/a.c\n';
    mkdirSync(at('bin'));
    writeFileSync(at('bin/ninja'), `#!/bin/sh\ncase $4 in deps) printf '%s' '${deps}';; *) printf '%s' "$INPUTS";; esac\n`, { mode: 0o755 });
    const { PATH } = process.env;
    try {
      Object.assign(process.env, { PATH: `${at('bin')}:${PATH}`, INPUTS: inputs });
      expect(compiled(dir, ['qemu'])).toEqual(['a.c', 'b.h', 'gdb-xml/arm.xml', 'hw/new.c', 'include/mac.h']);
      process.env.INPUTS = `${inputs}p/later.c.o\n`;
      expect(() => compiled(dir, ['qemu'])).toThrow('no record of 1 objects, first p/later.c.o');
    } finally {
      process.env.PATH = PATH;
      delete process.env.INPUTS;
    }
  });
});
