import { parentPort } from "node:worker_threads";
// Keep a real thread alive without advertising readiness.
parentPort.on("message", () => {});
