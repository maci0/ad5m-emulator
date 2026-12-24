// Test page of the firmware source picker. ?case= names a server behaviour in
// vite.config.ts, "none" a page without a firmware pack, "nomachine" one without
// a machine, ?one offers a single version, ?room=dark the page's dark colours,
// ?leaving asks before a machine that runs is stopped.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../../web/src/styles/tokens.css';
import '../../../web/src/styles/base.css';
import { type MachinePower, mountSourcePicker, type PickedDisk } from '../../../web/src/disk/source-picker';
import { openPickedDisk } from '../../../web/src/disk/recipe-disk';

export interface PickerTestHooks {
  disks: PickedDisk[];
  released: number;
  /** Reads the disk that was handed over last, as the VM's worker does. */
  read(offset: number, length: number): Promise<number[]>;
  /** The machine that was made from the disk. `software`: the version on it. */
  power(now: MachinePower, software?: string, forgeX?: string): void;
  /** The machine ends by itself; `again` names the button that starts it anew. */
  end(why: string, again: string | null): void;
}

const query = new URLSearchParams(location.search);
const name = query.get('case') ?? 'ok';
if (query.get('room') === 'dark') document.documentElement.dataset.room = 'dark';

const hooks: PickerTestHooks = {
  disks: [],
  released: 0,
  async read(offset, length) {
    const disk = hooks.disks.at(-1);
    if (!disk) throw new Error('no disk');
    return [...await (await openPickedDisk(disk)).read(offset, length)];
  },
  power: (now, software, forgeX) => sources.power(now, software, forgeX),
  end: (why, again) => sources.stopped('The printer has stopped', why, again === null ? null : { text: again, go: () => { document.title = again; } }),
};
(window as unknown as { hooks: PickerTestHooks }).hooks = hooks;

const sources = mountSourcePicker(document.getElementById('place')!, {
  machineAvailable: name !== 'nomachine',
  firmware: name.startsWith('no') ? [] : (query.has('one') ? ['5.1.9'] : ['5.2.0', '5.1.9']).map((version) => ({ version, recipeUrl: `${new URL('.', location.href).pathname}fw/${name}/${version}/recipe.json` })),
  machineBytes: 6_000_000,
  allowLocalOnly: query.has('local'),
  onDisk: (disk) => hooks.disks.push(disk),
  onRelease: () => { hooks.released++; },
  ...(query.has('leaving') && { leaving: () => 'This switches the printer off.' }),
});
