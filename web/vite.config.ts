import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In dev, the API runs separately (npm run dev:server) on :8080.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:8080', '/mcp': 'http://localhost:8080' },
  },
});
