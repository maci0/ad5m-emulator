// Adds the cross-origin isolation headers that GitHub Pages cannot send.
// Only same-origin responses are rewritten. Registered by
// src/twin/isolation.ts, which reloads the page once.
// SPDX-License-Identifier: GPL-2.0-or-later

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (new URL(request.url).origin !== self.location.origin) return;
  // Browsers reject a re-fetch of these from a worker.
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return;
  event.respondWith(
    fetch(request).then((res) => {
      if (res.type === 'opaqueredirect' || res.status === 0) return res;
      const headers = new Headers(res.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
      headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      const noBody = res.status === 204 || res.status === 205 || res.status === 304;
      return new Response(noBody ? null : res.body, { status: res.status, statusText: res.statusText, headers });
    }),
  );
});
