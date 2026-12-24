// Test page of the ready-made sticks, with a made-up package and a stick that
// only takes files. ?CASE names the server's behaviour, see vite.config.ts;
// "none" is a site without a copy.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../../web/src/styles/tokens.css';
import '../../../web/src/styles/base.css';
import '../../../web/src/ui/stick-files.css';
import type { StickFile } from '../../../web/src/disk/usb-stick';
import type { StickStore } from '../../../web/src/disk/stick-store';
import { Installers } from '../../../web/src/ui/installers';
import { PACKAGE } from './package.ts';

const name = location.search.slice(1);
const files = new Map<string, Blob>();
const stick = {
  store: { content: (path: string) => files.get(path) ?? null } as unknown as StickStore,
  install: async ({ name: path, data }: StickFile) => { files.set(path, data); },
};
const installers = new Installers(stick, undefined, [{ ...PACKAGE, url: name === 'none' ? null : `./packages/${name}/${PACKAGE.name}` }]);
document.getElementById('app')!.append(installers.view());
Object.assign(window, {
  /** What is on the stick, by name and size. */
  onStick: () => [...files].map(([path, { size }]) => `${path} ${size}`),
});
