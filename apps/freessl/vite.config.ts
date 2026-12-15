import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { brandAsset } from "@cloudfn/brand";
import { mkdir, copyFile, readFile } from "node:fs/promises";
const brandAssets = ["cloudfn-mark.svg", "cloudfn-logo.svg", "favicon.ico"];
export default defineConfig({
  plugins: [
    react(),
    {
      name: "cloudfn-brand",
      configureServer(server) {
        server.middlewares.use("/brand", async (req, res, next) => {
          const name = new URL(
            req.url || "/",
            "http://localhost",
          ).pathname.slice(1);
          if (!brandAssets.includes(name)) return next();
          try {
            const data = await readFile(brandAsset(name));
            res.setHeader(
              "Content-Type",
              name.endsWith(".svg") ? "image/svg+xml" : "image/x-icon",
            );
            res.end(data);
          } catch (error) {
            next(error);
          }
        });
      },
      async closeBundle() {
        await mkdir("dist/brand", { recursive: true });
        for (const name of brandAssets) {
          await copyFile(brandAsset(name), `dist/brand/${name}`);
        }
      },
    },
  ],
  server: { proxy: { "/api": "http://127.0.0.1:8090" } },
  build: { sourcemap: false },
});
