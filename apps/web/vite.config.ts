import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => {
  // Read only the API port from the repository root .env so the dev proxy follows the API.
  // Nothing loaded here is exposed to client code (only VITE_* variables are).
  const rootEnv = loadEnv(mode, '../../', 'PORT');
  const apiTarget = `http://localhost:${rootEnv.PORT || '4000'}`;

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      strictPort: true,
      // Same-origin in development: the browser talks to Vite, Vite forwards to the API.
      proxy: { '/api': apiTarget, '/healthz': apiTarget, '/readyz': apiTarget },
    },
  };
});
