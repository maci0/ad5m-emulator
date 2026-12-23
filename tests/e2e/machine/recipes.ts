// The recipes that choice.spec.ts answers with, which its site pins.
// SPDX-License-Identifier: GPL-2.0-or-later

import { recipe, type Version } from '../picker/fixtures.ts';
import { REMOTE } from '../run.ts';

export { VERSIONS, type Version } from '../picker/fixtures.ts';

/** The page takes this one for a pack of an earlier release. */
export const OLD = { version: '5.2.0', name: 'd'.repeat(12), release: 'before' } as const;

/** `old`: as OLD has it. */
export function served(version: Version, old = false): string {
  const at = (server: string) => `${REMOTE.url}${server}/slow/${version}.tgz`;
  return JSON.stringify({ ...recipe(version, { vendor: at('vendor'), archive: at('archive') }, false), ...(old && { add_ons: true }) });
}
