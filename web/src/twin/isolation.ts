// Cross-origin isolation, needed for SharedArrayBuffer and WASM threads.
// Injected into every page by vite.config.ts. Registers coi-sw.js and reloads
// once per tab. If that does not help, the page stays usable without threads.
// <html data-isolation="settled"> says that no reload will follow.
// SPDX-License-Identifier: GPL-2.0-or-later

const RELOADED = 'ad5m-isolation-reload';

/** Returns true if it reloads the page. */
async function isolate(): Promise<boolean> {
  if (window.crossOriginIsolated) {
    sessionStorage.removeItem(RELOADED);
    return false;
  }
  if (!window.isSecureContext || !('serviceWorker' in navigator)) {
    console.warn('No cross-origin isolation: service workers are unavailable here.');
    return false;
  }
  if (sessionStorage.getItem(RELOADED)) {
    console.warn('No cross-origin isolation after the service worker reload.');
    return false;
  }
  await navigator.serviceWorker.register(new URL('coi-sw.js', document.baseURI));
  await navigator.serviceWorker.ready;
  sessionStorage.setItem(RELOADED, '1');
  location.reload();
  return true;
}

isolate().catch((err: unknown) => {
  console.warn('No cross-origin isolation:', err);
  return false;
}).then((reloads) => {
  if (!reloads) document.documentElement.dataset['isolation'] = 'settled';
});

export {};
