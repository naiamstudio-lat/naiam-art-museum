import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  // Relative paths: the same build works on Cloudflare Pages (root),
  // GitHub Pages (/<repo>/) and any preview subpath.
  base: './',
  build: {
    rollupOptions: {
      input: {
        museum: resolve(root, 'index.html'),
        // Language entry pages: same museum, localized share meta.
        // Cloudflare Pages clean URLs serve them at /en and /es.
        museumEn: resolve(root, 'en.html'),
        museumEs: resolve(root, 'es.html'),
        panel: resolve(root, 'panel.html'),
        // Public artist open call: Cloudflare Pages clean URLs serve
        // artist.html at /artist.
        artist: resolve(root, 'artist.html'),
      },
    },
  },
});
