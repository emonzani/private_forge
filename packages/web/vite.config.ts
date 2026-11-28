import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [svelte()],
  server: {
    port: 5320,
    proxy: {
      "/api": { target: "http://127.0.0.1:3900", changeOrigin: true },
      "/metrics": { target: "http://127.0.0.1:3900", changeOrigin: true },
      "/health": { target: "http://127.0.0.1:3900", changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
