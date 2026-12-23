import { statSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import { bundledParts, licencePage } from './src/licences/render.ts';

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

const DISK_WORKER = "new Worker(new URL('./disk-worker.ts', import.meta.url), { type: 'module' })";

/**
 * A page that is left open while the site changes can still start its worker:
 * the script is part of the page. wasm/test loads the sources without a build,
 * so they cannot say this themselves.
 */
const inlineDiskWorker: Plugin = {
  name: 'inline-disk-worker',
  enforce: 'pre',
  apply: 'build',
  transform(code, id) {
    if (!id.endsWith('/src/vm/machine.ts')) return null;
    if (!code.includes(DISK_WORKER)) throw new Error('machine.ts does not start its disk worker as vite.config.ts expects');
    return { code: `import DiskWorker from './disk-worker?worker&inline';\n${code.replace(DISK_WORKER, 'new DiskWorker()')}`, map: null };
  },
};

// Relative base, so the build works at /ad5m-emulator/ on Pages and at /.
export default defineConfig({
  base: './',
  // The server may pack the model, then its Content-Length is not what the page counts.
  define: { 'import.meta.env.MODEL_BYTES': String(statSync(new URL('./src/scene/model/printer.glb', import.meta.url)).size) },
  plugins: [isolationScript, inlineDiskWorker, licencePage(import.meta.dirname), bundledParts(import.meta.dirname)],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: { input: ['index.html', 'panels.html', 'licences.html'] },
  },
  worker: { format: 'es', plugins: () => [bundledParts(import.meta.dirname)] },
  server: { headers: isolation },
  // No isolation headers here, like Pages, so tests cover coi-sw.js. The empty
  // object is needed: preview inherits server.headers by default.
  preview: { headers: {} },
});
