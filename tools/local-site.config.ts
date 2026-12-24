// The page for tools/local.ts. One build serves every release: the list of
// packs and the directory of QEMU come from local.js, which the server makes
// at the start.
// SPDX-License-Identifier: GPL-2.0-or-later

import config from '../web/vite.config.ts';

/** End of the module's path, what stands there, what replaces it. */
const REPLACED = [
  ['/web/src/disk/published.ts', 'import list from "./published-packs.json" with { type: "json" };', 'const list = globalThis.AD5M_LOCAL.list;'],
  ['/web/src/disk/installers.ts', 'const LOCAL: Readonly<Record<string, string>> = {};', 'const LOCAL = globalThis.AD5M_LOCAL.installers;'],
  ['/web/src/main.ts', "import.meta.env['VITE_MACHINE']", 'globalThis.AD5M_LOCAL.machine'],
] as const;

export default {
  ...config,
  plugins: [...(config.plugins ?? []), {
    name: 'local-release',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const found = REPLACED.find(([end]) => id.endsWith(end));
      if (!found) return null;
      const [, from, to] = found;
      const parts = code.split(from);
      if (parts.length !== 2) throw new Error(`${id} has ${from} ${parts.length - 1} times, not once`);
      return { code: parts.join(to), map: null };
    },
    transformIndexHtml: {
      order: 'post' as const,
      handler: () => [{ tag: 'script', attrs: { src: './local.js' }, injectTo: 'head-prepend' as const }],
    },
  }],
};
