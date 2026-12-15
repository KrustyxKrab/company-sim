import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In dev, the UI runs on Vite and talks to `sim serve` (port 4173, or SIM_PORT).
const sim = process.env.SIM_PORT ?? "4173";
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": `http://127.0.0.1:${sim}`,
      "/ws": { target: `ws://127.0.0.1:${sim}`, ws: true },
    },
  },
  build: { outDir: "dist", chunkSizeWarningLimit: 2000 },
});
