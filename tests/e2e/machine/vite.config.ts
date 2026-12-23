// The site as it is with a machine, for ../choice.spec.ts. There is no emulator
// behind it: a start gets as far as its download. This server isolates the page
// itself, so that a test can answer the page's requests in place of a service
// worker. DEV puts the scene and the picture for the printer on `window`, for
// ../camera.spec.ts.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import list from '../../../web/src/disk/published-packs.json' with { type: 'json' };
import site from '../../../web/vite.config.ts';
import { OLD, served, VERSIONS, type Version } from './recipes.ts';
import { MACHINE_DIR } from '../run.ts';

/** The page takes only the recipes that its list names, so that has to name those of the test. */
const invented: Plugin = {
  name: 'invented-recipes',
  enforce: 'pre',
  transform(_, id) {
    if (!id.endsWith('/src/disk/published-packs.json')) return null;
    const pin = (text: string) => ({ size: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });
    const packs = list.packs.filter((p) => p.version in VERSIONS).map((p) => ({ ...p, served: pin(served(p.version as Version)) }));
    const recipe = { size: 1, sha256: OLD.name.padEnd(64, '0') };
    const earlier = [{ release: OLD.release, sources: [], packs: [{ version: OLD.version, recipe, pack: recipe, served: pin(served(OLD.version, true)) }] }];
    return { code: JSON.stringify({ ...list, packs, earlier }), map: null };
  },
};

export default {
  ...site,
  plugins: [invented, ...(site.plugins ?? [])],
  define: { ...site.define, 'import.meta.env.DEV': 'true' },
  root: fileURLToPath(new URL('../../../web', import.meta.url)),
  build: { ...site.build, outDir: MACHINE_DIR },
  preview: { headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } },
};
