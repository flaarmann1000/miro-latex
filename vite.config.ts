import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// Zwei Einstiegsseiten:
//  - index.html: wird von Miro unsichtbar geladen (registriert den Klick auf das App-Icon)
//  - app.html:   das Panel, das sich links im Board öffnet
export default defineConfig({
  server: { port: 3000 },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        app: resolve(__dirname, 'app.html'),
      },
    },
  },
});
