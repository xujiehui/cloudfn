import { parentPort } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { executeSandbox, validateSandboxCode } from "../lib/sandbox-core";
import type { SandboxExecutionOptions, SandboxInput, SandboxResult, SandboxValidation, JsonValue } from "../lib/sandbox-types";
import type { FileRequest } from "../lib/file-types";
import type { StorageRequest } from "../lib/storage-types";

if (!parentPort) throw new Error("Sandbox worker requires a parent port");
const port = parentPort;
interface Job {
  id: string; active: boolean; nextRequest: number;
  pending: Map<string, { kind: "storage" | "files"; resolve: (value: JsonValue) => void; reject: (error: Error) => void }>;
}
let current: Job | null = null;
let completed = 0;
const engineStarted = performance.now();
const QuickJS = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
const engineInitMs = Math.max(0, performance.now() - engineStarted);

function capability(job: Job, kind: "storage" | "files") {
  return (request: StorageRequest | FileRequest): Promise<JsonValue> => new Promise((resolve, reject) => {
    if (!job.active || current !== job) { reject(Object.assign(new Error("Invocation closed"), { code: kind === "files" ? "FILE_CLOSED" : "STORAGE_CLOSED" })); return; }
    const requestId = job.id + "/" + ++job.nextRequest;
    job.pending.set(requestId, { kind, resolve, reject });
    try { port.postMessage({ kind: `${kind}_request`, jobId: job.id, requestId, json: JSON.stringify(request) }); }
    catch {
      job.pending.delete(requestId);
      reject(Object.assign(new Error("Capability unavailable"), { code: kind === "files" ? "FILE_STORAGE_UNAVAILABLE" : "STORAGE_UNAVAILABLE" }));
    }
  });
}
function response(message: Record<string, unknown>): void {
  const job = current;
  if (!job?.active || message.jobId !== job.id || typeof message.requestId !== "string") return;
  const operation = job.pending.get(message.requestId);
  if (!operation || message.kind !== `${operation.kind}_response`) return;
  job.pending.delete(message.requestId);
  try {
    if (typeof message.json !== "string") throw new Error();
    const value = JSON.parse(message.json);
    if (value.ok === true) operation.resolve(value.value);
    else operation.reject(Object.assign(new Error("Capability operation failed"), { code: value.error?.code }));
  } catch { operation.reject(Object.assign(new Error("Invalid capability response"), { code: operation.kind === "files" ? "FILE_INVALID_RESPONSE" : "STORAGE_INVALID_RESPONSE" })); }
}
async function run(message: Record<string, unknown>): Promise<void> {
  if (current || typeof message.jobId !== "string" || !message.task || typeof message.task !== "object") {
    port.postMessage({ kind: "result", jobId: message.jobId, ok: false, reusable: false }); port.close(); return;
  }
  const task = message.task as ({ kind: "execute"; input: SandboxInput } | { kind: "validate"; code: string }) & { options?: SandboxExecutionOptions };
  const job: Job = { id: message.jobId, active: true, nextRequest: 0, pending: new Map() };
  current = job;
  let result: SandboxResult | SandboxValidation | undefined;
  let ok = false; let reusable = false;
  try {
    if (task.kind === "validate") result = validateSandboxCode(QuickJS, task.code, task.options);
    else if (task.kind === "execute") {
      result = await executeSandbox(QuickJS, task.input, {
        ...(message.storageEnabled === true ? { storage: capability(job, "storage") } : {}),
        ...(message.filesEnabled === true ? { files: capability(job, "files") } : {}),
      }, task.options);
      // Prewarming belongs to pool startup, not to the first HTTP invocation.
      // Any invocation that did wait for readiness reports only its own wait.
      result.metrics = { ...(result.metrics ?? { clock: "monotonic" }), engineCold: message.waitedForStartup === true,
        engineInitMs: 0, workerReused: completed > 0,
        workerInitMs: typeof message.readyWaitMs === "number" ? message.readyWaitMs : 0 };
    } else throw new Error("Invalid task");
    ok = true; reusable = result.error?.code !== "RUNTIME_ERROR";
  } catch {
    // Native traps and VM disposal failures poison this engine; hide host stacks.
    ok = false; reusable = false;
  } finally {
    job.active = false;
    for (const pending of job.pending.values()) pending.reject(Object.assign(new Error("Invocation closed"), { code: pending.kind === "files" ? "FILE_CLOSED" : "STORAGE_CLOSED" }));
    job.pending.clear(); current = null; completed++;
  }
  port.postMessage({ kind: "result", jobId: job.id, ok, reusable, ...(ok ? { result } : {}) });
  if (!reusable) port.close();
}

port.on("message", (message: unknown) => {
  if (!message || typeof message !== "object") return;
  const data = message as Record<string, unknown>;
  if (data.kind === "storage_response" || data.kind === "files_response") response(data);
  else if (data.kind === "job") void run(data);
});
port.postMessage({ kind: "ready", protocol: 1, engineInitMs });
