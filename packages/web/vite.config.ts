import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In dev, the UI runs on Vite and talks to `sim serve` on port 4173.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:4173",
      "/ws": { target: "ws://127.0.0.1:4173", ws: true },
    },
  },
  build: { outDir: "dist", chunkSizeWarningLimit: 2000 },
});
