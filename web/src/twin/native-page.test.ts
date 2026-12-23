// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, test } from 'bun:test';
import { nativeMachine, type PagePlace, tabStorage } from './native-page';

const TOKEN = '0123456789abcdef0123456789abcdef';
const URL_OK = { url: `ws://127.0.0.1:4321/?token=${TOKEN}`, addOns: true, forgeXReads: true };

/** A tab at `href`; like a browser, replaceState changes the location. */
function tab(href: string, kept: string[] = []) {
  let at = new URL(href);
  const place: PagePlace = {
    location: { get hash() { return at.hash; }, get hostname() { return at.hostname; }, get pathname() { return at.pathname; }, get search() { return at.search; } },
    history: { replaceState: (_d, _t, to) => void (at = new URL(String(to), at)) },
    storage: { getItem: () => kept.at(-1) ?? null, setItem: (_k, v) => void kept.push(v) },
  };
  return { place, kept, href: () => at.href };
}

describe('nativeMachine', () => {
  test('takes port and token from the fragment and removes them from the address', () => {
    for (const host of ['127.0.0.1:8080', 'localhost:8080', '[::1]:8080']) {
      const t = tab(`http://${host}/x/?a=1#native=4321:${TOKEN}`);
      expect(nativeMachine(t.place)).toEqual(URL_OK);
      expect(t.href()).toBe(`http://${host}/x/?a=1`);
      // A reload has no fragment any more.
      expect(nativeMachine(t.place)).toEqual(URL_OK);
    }
  });

  test('the address says if the disk cannot take Forge-X, also after a reload', () => {
    const t = tab(`http://127.0.0.1/#native=4321:${TOKEN}&add-ons=no`);
    for (let i = 0; i < 2; i++) expect(nativeMachine(t.place)).toEqual({ ...URL_OK, addOns: false });
    expect(nativeMachine(tab(`http://127.0.0.1/#native=4321:${TOKEN}&add-ons=no&forge-x-usb=no`).place)).toEqual({ ...URL_OK, addOns: false, forgeXReads: false });
    expect(nativeMachine(tab(`http://127.0.0.1/#native=4321:${TOKEN}&forge-x-usb=no`).place)).toEqual({ ...URL_OK, forgeXReads: false });
    expect(t.href()).toBe('http://127.0.0.1/');
  });

  test('a page from elsewhere is refused, keeps no token and uses no kept one', () => {
    for (const host of ['maci0.github.io', '127.0.0.1.example.org', 'localhost.example.org', '192.168.1.5', '127.0.0.2']) {
      const t = tab(`https://${host}/ad5m-emulator/#native=4321:${TOKEN}`);
      expect(nativeMachine(t.place)).toHaveProperty('refused');
      expect(t.href()).toBe(`https://${host}/ad5m-emulator/`);
      expect(t.kept).toEqual([]);
      expect(nativeMachine(tab(`https://${host}/`, [`#native=4321:${TOKEN}`]).place)).toBeNull();
    }
  });

  test('without a machine in the address the page stays as it is', () => {
    const t = tab('http://127.0.0.1:8080/#other');
    expect(nativeMachine(t.place)).toBeNull();
    expect(t.href()).toEndWith('#other');
  });

  test('a malformed address is refused, not used', () => {
    for (const bad of ['', '4321', `4321:${TOKEN}0`, `evil.example:4321:${TOKEN}`, `123456:${TOKEN}`, '4321:zz', `4321:${TOKEN}&add-ons=yes`]) {
      expect(nativeMachine(tab(`http://127.0.0.1/#native=${bad}`).place)).toHaveProperty('refused');
    }
  });
});

test('a browser that refuses its storage still opens the page', () => {
  const g = globalThis as { sessionStorage?: unknown };
  const before = Object.getOwnPropertyDescriptor(g, 'sessionStorage');
  Object.defineProperty(g, 'sessionStorage', { configurable: true, get: () => { throw new DOMException('refused', 'SecurityError'); } });
  try {
    const store = tabStorage();
    store.setItem('a', 'b');
    expect(store.getItem('a')).toBeNull();
  } finally {
    if (before) Object.defineProperty(g, 'sessionStorage', before);
    else delete g.sessionStorage;
  }
});
