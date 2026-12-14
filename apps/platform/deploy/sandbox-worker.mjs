// Development loader: once per prewarmed thread, never once per job.
// Production uses sandbox-dist/sandbox-worker.mjs without tsx/tsImport.
import { parentPort } from "node:worker_threads";
import { tsImport } from "tsx/esm/api";

try { await tsImport("./sandbox-worker-runtime.ts", import.meta.url); }
catch { parentPort?.postMessage({ kind: "boot_error" }); parentPort?.close(); }
