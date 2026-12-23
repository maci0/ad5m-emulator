// Chooses what the page opens on: the machine that tools/bridge/live.ts runs on
// this computer, if the address names one, else the recording. A browser
// machine takes the same way: OpeningView.attachLive() with its TwinBackend.
// SPDX-License-Identifier: GPL-2.0-or-later

import { NativeTwinBackend } from './native-backend';
import type { OpeningView } from './opening';

/** Fragment that live.ts prints: #native=PORT:TOKEN, at its end whether the disk cannot take Forge-X, and whether that cannot read a USB stick there. */
const FRAGMENT = /^#native=(\d{1,5}):([0-9a-f]{32})(&add-ons=no)?(&forge-x-usb=no)?$/;
const KEPT = 'ad5m-native';

export interface PagePlace {
  location: Pick<Location, 'hash' | 'hostname' | 'pathname' | 'search'>;
  history: Pick<History, 'replaceState'>;
  /** Per tab; a reload finds the machine again. */
  storage: Pick<Storage, 'getItem' | 'setItem'>;
}

/** The page runs on the visitor's own computer. */
export const isLoopback = (host: string) => host === '127.0.0.1' || host === 'localhost' || host === '[::1]';

/**
 * The bridge that the address names, or why it is refused, or null. The token
 * leaves the address bar in every case. The host is fixed: an address can only
 * name a port of this computer.
 */
export function nativeMachine({ location, history, storage }: PagePlace): { url: string; addOns: boolean; forgeXReads: boolean } | { refused: string } | null {
  const { hash } = location;
  const named = hash.startsWith('#native=');
  if (named) history.replaceState(null, '', location.pathname + location.search);
  if (!isLoopback(location.hostname)) {
    return named ? { refused: 'A page from the internet does not connect to a printer on this computer. Open the address that live.ts prints.' } : null;
  }
  const m = FRAGMENT.exec(named ? hash : storage.getItem(KEPT) ?? '');
  if (!m) return named ? { refused: 'The address of the printer is incomplete.' } : null;
  if (named) storage.setItem(KEPT, hash);
  return { url: `ws://127.0.0.1:${m[1]}/?token=${m[2]}`, addOns: m[3] === undefined, forgeXReads: m[4] === undefined };
}

/** The storage of the tab, or none where the browser refuses to hand it out. */
export function tabStorage(): PagePlace['storage'] {
  try {
    return sessionStorage;
  } catch {
    return { getItem: () => null, setItem: () => {} };
  }
}

/** Starts `view` with the source that the address asks for. Whether that is a machine on this computer. `chamberPicture`: what its camera sees. */
export function openSource(view: OpeningView, chamberPicture?: () => Promise<Uint8Array>, place: PagePlace = { location, history, storage: tabStorage() }): boolean {
  const machine = nativeMachine(place);
  if (machine && 'url' in machine) {
    view.attachLive(new NativeTwinBackend(machine.url, machine.addOns, machine.forgeXReads, chamberPicture));
    return true;
  }
  if (machine) view.report(machine.refused);
  void view.start();
  return false;
}
