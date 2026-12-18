import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const page = (name) => fileURLToPath(new URL(name, import.meta.url));

export default defineConfig({
  server: { proxy: { '/api/hil': 'http://127.0.0.1:3000', '/ws': { target: 'ws://127.0.0.1:3000', ws: true } } },
  build: { rollupOptions: { input: { main: page('./index.html'), three: page('./three.html') } } },
});
