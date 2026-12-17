import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true },
  server: {
    port: 5173,
    host: "0.0.0.0",
    proxy: { "/api": { target: "http://localhost:8787", changeOrigin: false } },
  },
});
