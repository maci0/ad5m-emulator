// The images of the two controllers, by the names that an official update gives them.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Properties of the machine: the images in `dir`, and the eboard's boot loader. */
export function controllers(dir: string, loader: string): string {
  const image = (name: RegExp): string => {
    const found = readdirSync(dir).filter((f) => name.test(f));
    if (found.length !== 1) throw new Error(`${found.length} files ${name} in ${dir}`);
    return join(dir, found[0]!);
  };
  return `mainboard-fw=${image(/^Mainboard-.*\.bin$/)},eboard-fw=${image(/^Eboard-.*\.hex$/)},eboard-boot=${loader}`;
}
