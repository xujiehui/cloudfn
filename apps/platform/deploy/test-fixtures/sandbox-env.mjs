// Trusted worker fixture: verify the host grants only the documented environment.
import { parentPort } from "node:worker_threads";
parentPort.on("message", message => {
  if (message?.kind !== "job") return;
  parentPort.postMessage({ kind: "result", jobId: message.jobId, ok: true, reusable: true,
    result: { success: true, output: { ...process.env }, durationMs: 0, logs: [], logsTruncated: false } });
});
parentPort.postMessage({ kind: "ready", protocol: 1, engineInitMs: 0 });
