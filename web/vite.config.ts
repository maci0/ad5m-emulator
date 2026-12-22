import { defineConfig, type Plugin } from 'vite';

const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

/** Load src/twin/isolation.ts first on every page. */
const isolationScript: Plugin = {
  name: 'isolation-script',
  transformIndexHtml: {
    order: 'pre',
    handler: () => [{
      tag: 'script', attrs: { type: 'module', src: '/src/twin/isolation.ts' }, injectTo: 'head-prepend',
    }],
  },
};

// Relative base, so the build works at /ad5m-emulator/ on Pages and at /.
export default defineConfig({
  base: './',
  plugins: [isolationScript],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: { input: ['index.html', 'panels.html'] },
  },
  worker: { format: 'es' },
  server: { headers: isolation },
  // No isolation headers here, like Pages, so tests cover coi-sw.js. The empty
  // object is needed: preview inherits server.headers by default.
  preview: { headers: {} },
});
