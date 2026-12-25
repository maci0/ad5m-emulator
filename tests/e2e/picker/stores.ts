// Test page of what the page keeps in the browser: hands the stores to the
// test, which calls them in several tabs and closes these.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as disk from '../../../web/src/vm/disk-store';
import * as state from '../../../web/src/vm/state-store';
import * as machine from '../../../web/src/vm/stored-machine';
import * as plastic from '../../../web/src/ui/plastic-store';
import { machineDirs, machineIn, type PublishedPacks } from '../../../web/src/disk/published';
import published from '../../../web/src/disk/published-packs.json';
import { SavedView } from '../../../web/src/ui/saved';
import { StickStore } from '../../../web/src/disk/stick-store';

const stores = { disk, state, machine, plastic, SavedView, StickStore, published: published as PublishedPacks, machineDirs, machineIn };
export type Stores = typeof stores;
(window as unknown as { stores: Stores }).stores = stores;
