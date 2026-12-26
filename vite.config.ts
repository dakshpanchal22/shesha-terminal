import { defineConfig } from 'vite';

// The screen is served same-origin with the engine by server/desk.ts in every
// real run. This config exists for local UI work only, and its proxy injects
// the seat token from the shell, never from the bundle.
const engine = process.env.SHESHA_ENGINE ?? 'http://127.0.0.1:8091';
const token = process.env.SHESHA_SEAT_TOKEN ?? '';

export default defineConfig({
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/v1': {
        target: engine,
        changeOrigin: true,
        ws: true,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
    },
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: true,
  },
});
