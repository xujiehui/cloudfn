import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { build } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
await build({
  configFile: false, root, publicDir: false,
  ssr: { target: "node", noExternal: ["acorn"], external: ["quickjs-emscripten-core", "@jitl/quickjs-wasmfile-release-sync"] },
  build: {
    ssr: resolve(root, "deploy/sandbox-worker-runtime.ts"), target: "node24", outDir: resolve(root, "sandbox-dist"),
    emptyOutDir: true, copyPublicDir: false, minify: false, sourcemap: false,
    rolldownOptions: { output: { format: "es", entryFileNames: "sandbox-worker.mjs", chunkFileNames: "chunks/[name]-[hash].mjs" } },
  },
});
const worker = await readFile(resolve(root, "sandbox-dist/sandbox-worker.mjs"), "utf8");
if (/\btsImport\b|from\s*["']tsx(?:\/|["'])|import\s*\(["'][^"']+\.ts["']/.test(worker)) throw new Error("Production sandbox must not load TypeScript at runtime.");
