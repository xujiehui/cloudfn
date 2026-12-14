import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

export default defineConfig({
  root: resolve(projectRoot, "deploy/ui"),
  plugins: [react()],
  publicDir: resolve(projectRoot, "public"),
  resolve: { alias: { "@": projectRoot } },
  css: { postcss: resolve(projectRoot, "postcss.config.mjs") },
  build: { outDir: resolve(projectRoot, "selfhost-dist"), emptyOutDir: true },
});
