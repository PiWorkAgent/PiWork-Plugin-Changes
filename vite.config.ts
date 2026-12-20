import { defineConfig } from 'vite';

// The panel page is served from the plugin root through `pi-plugin://`, so
// every asset URL must stay relative.
export default defineConfig({
  base: './',
  build: {
    outDir: 'ui',
    emptyOutDir: true,
    target: 'es2022',
  },
});
