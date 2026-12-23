import { randomUUID } from 'node:crypto';
import { defineConfig } from 'vite';

const backend = '127.0.0.1:' + (process.env.OMP_GUI_PORT ?? 3777);

export default defineConfig({
  root: 'web',
  plugins: [{
    name: 'relay-build-id',
    apply: 'build',
    // Сервер может измениться даже при неизменных именах файлов интерфейса.
    transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'relay-build-id', content: randomUUID() }, injectTo: 'head' }],
  }],
  esbuild: { jsx: 'automatic' },
  build: { rollupOptions: { output: { manualChunks: {
    highlighting: ['highlight.js/lib/common'],
    terminal: ['@xterm/xterm', '@xterm/addon-fit'],
  } } } },
  server: {
    host: '127.0.0.1',
    port: Number(process.env.OMP_VITE_PORT ?? 5173),
    strictPort: true,
    proxy: {
      '/ws': { target: 'ws://' + backend, ws: true },
      '/terminal': { target: 'ws://' + backend, ws: true },
      '/exports': 'http://' + backend,
      '/usage': 'http://' + backend,
      '/video': { target: 'http://' + backend, timeout: 0, proxyTimeout: 0 },
      '/auth/session': { target: 'http://' + backend, changeOrigin: false },
      '/healthz': 'http://' + backend,
    },
  },
});
