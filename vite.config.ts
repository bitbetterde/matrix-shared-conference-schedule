import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

export default defineConfig({
  // Relative asset paths, so the build works under any sub-path (GitHub Pages project sites).
  base: './',
  plugins: [preact()],
  server: { port: 5173, strictPort: true },
});
