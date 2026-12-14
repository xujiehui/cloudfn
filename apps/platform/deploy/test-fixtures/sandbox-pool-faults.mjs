// A trusted real Worker fixture tests native thread failure/protocol quarantine.
// It never evaluates caller-provided code or ships in the production bundle.
import { parentPort } from "node:worker_threads";

parentPort.on("message", message => {
  if (message?.kind !== "job") return;
  const effect = message.task?.input?.event?.effect;
  if (effect === "exit") process.exit(23);
  if (effect === "throw") throw new Error("PRIVATE_NATIVE_FAILURE_SENTINEL");
  if (effect === "block") { while (true) {} }
  if (effect === "unusable") {
    parentPort.postMessage({ kind: "result", jobId: message.jobId, ok: false, reusable: false });
    return;
  }
  parentPort.postMessage({ kind: "result", jobId: message.jobId, ok: true, reusable: true, result: {
    success: true, output: "healthy", durationMs: 0, logs: [], logsTruncated: false,
    metrics: { clock: "monotonic", vmTotalMs: 0 },
  } });
});
parentPort.postMessage({ kind: "ready", protocol: 1, engineInitMs: 0 });
