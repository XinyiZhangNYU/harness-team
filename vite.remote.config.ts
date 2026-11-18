import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

// The phone page for remote access. Its own files live under /shell/ so /assets/ always means the computer's UI.
// VITE_HT_RELAY (wss://…) is the relay a code is entered for; without it the page's own server.
export default defineConfig({
  root: resolve(import.meta.dirname, 'web/remote'),
  base: '/',
  envDir: import.meta.dirname,
  plugins: [react()],
  build: {
    outDir: resolve(import.meta.dirname, 'web/remote-dist'),
    assetsDir: 'shell',
    emptyOutDir: true,
  },
});
