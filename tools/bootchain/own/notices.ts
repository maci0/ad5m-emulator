// The licence that the head of a source file names.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';

export const NO_NOTICE = 'GPL-2.0, no notice in the file';

/** First match wins, on text without comment marks and line breaks. Without a name, the match has it. */
const NOTICES: readonly [notice: RegExp, name?: string][] = [
  [/(?:SPDX-License-Identifier|\bGPL license)\s*:\s*\(?([\w.+-]+(?: (?:OR|AND|WITH) [\w.+-]+)*)/i],
  [/libfdt is dual licensed/i, 'GPL-2.0-or-later OR BSD-2-Clause'],
  [/BEER-WARE/i, 'Beerware'],
  [/Lesser General Public|Library General Public|\bLGPL\b/i, 'LGPL-2.1-or-later'],
  [/General Public License.{0,200}any later version/is, 'GPL-2.0-or-later'],
  [/General Public License|under the terms of the GPL|\bGPL\b/i, 'GPL-2.0'],
  [/Redistribution and use in source and binary/i, 'BSD'],
  [/Permission is hereby granted, free of charge/i, 'MIT'],
  [/Permission to use, copy, modify, and(?:\/or)? distribute/i, 'ISC'],
  [/Permission to use, copy, modify and distribute this software and its documentation is hereby granted, provided that both the copyright notice and this permission notice/i, 'MIT-CMU'],
  [/public domain/i, 'public domain'],
  [/conditions of distribution and use, see copyright notice in zlib|see zlib\.h for conditions of distribution and use/i, 'Zlib'],
];
/** A file with one of these has a notice, whether NOTICES knows it or not. */
const SIGNS = /SPDX|licensed under|Permission to use|Redistribution and use|public domain|All Rights Reserved/i;

/** Throws for a notice that NOTICES does not know. */
export function licence(path: string): string {
  const text = readFileSync(path, 'utf8').slice(0, 12_000).replace(/[\s*/#@;]+/g, ' ');
  for (const [notice, name] of NOTICES) {
    const found = notice.exec(text);
    if (found) return name ?? found[1]!;
  }
  const sign = SIGNS.exec(text);
  if (sign) throw new Error(`${path}: unknown notice, it has '${sign[0]}'`);
  return NO_NOTICE;
}
