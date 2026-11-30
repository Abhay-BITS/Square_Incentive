import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // The Beats CRM serves the app from /vibe/<slug>/v<version>/, so every built asset
  // path must be relative. Required.
  base: './',
  server: {
    // Local development: the app calls ./api/..., which the dev server forwards to the
    // backend running on port 5080 (`dotnet run --urls http://localhost:5080`).
    proxy: {
      '/api': 'http://localhost:5080',
    },
  },
})
