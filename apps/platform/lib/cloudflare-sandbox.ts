import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import baseVariant from "@jitl/quickjs-wasmfile-release-sync";
import wasmModule from "../vendor/quickjs.wasm";
import { executeSandbox, validateSandboxCode } from "./sandbox-core";
import type { ExecutionMetrics, SandboxExecutionOptions, SandboxInput, SandboxResult, SandboxValidation } from "./sandbox-types";
import type { SandboxCapabilities } from "./storage-types";

let modulePromise: Promise<QuickJSWASMModule> | undefined;
let activeExecutions = 0;
export const CLOUDFLARE_EXECUTION_CONCURRENCY = 2;
const metricNow = () => performance.now();
function metricElapsed(started: number): number {
  const elapsed = metricNow() - started;
  return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
}
function getModule(): Promise<QuickJSWASMModule> {
  if (!modulePromise) {
    const pending = newQuickJSWASMModuleFromVariant(newVariant(baseVariant, { wasmModule })).catch(error => {
      // An older failed request must not discard a replacement engine.
      if (modulePromise === pending) modulePromise = undefined;
      throw error;
    });
    modulePromise = pending;
  }
  return modulePromise;
}
class AdapterDeadline extends Error {}
class AdapterCancelled extends Error {}
function closeCapabilities(options?: SandboxExecutionOptions): void {
  try { options?.closeCapabilities?.(); } catch { /* Finalization must still release local capacity. */ }
}
async function beforeDeadline<T>(pending: Promise<T>, deadlineAt: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new AdapterCancelled();
  if (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt) throw new AdapterDeadline();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const value = await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new AdapterDeadline()), Math.max(0, deadlineAt - Date.now()));
      onAbort = () => reject(new AdapterCancelled());
      signal?.addEventListener("abort", onAbort, { once: true });
    })]);
    if (signal?.aborted) throw new AdapterCancelled();
    if (Date.now() >= deadlineAt) throw new AdapterDeadline();
    return value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}
// Only the WASM module is reused. Runtime, context and scoped capabilities are per invocation.
export async function executeCloudflare(input: SandboxInput, capabilities?: SandboxCapabilities, options?: SandboxExecutionOptions): Promise<SandboxResult> {
  const startedAt = Date.now();
  const deadlineAt = Math.min(options?.deadlineAt ?? Infinity, startedAt + 6000);
  const adapterStarted = metricNow();
  const metrics: ExecutionMetrics = { clock: "io-coarse" };
  if (options?.signal?.aborted) {
    closeCapabilities(options);
    return { success: false, executionState: "not_started", error: { code: "EXECUTION_CANCELLED", message: "执行请求已取消。" }, durationMs: 0, logs: [], logsTruncated: false, metrics };
  }
  // Awaiting host I/O keeps each 24 MiB runtime alive. Bound retained runtimes
  // per isolate and reject immediately instead of building an unbounded queue.
  if (activeExecutions >= CLOUDFLARE_EXECUTION_CONCURRENCY) {
    closeCapabilities(options);
    return { success: false, executionState: "not_started", error: { code: "EXECUTION_BUSY", message: "执行槽位已满，请稍后重试。" }, durationMs: 0, logs: [], logsTruncated: false, metrics: { ...metrics, adapterTotalMs: metricElapsed(adapterStarted) } };
  }
  activeExecutions++;
  let pending: Promise<QuickJSWASMModule> | undefined;
  let enteredCore = false;
  try {
    // Only the caller that starts initialization is cold. Concurrent callers
    // sharing its Promise are warm, but engineInitMs still includes their wait.
    metrics.engineCold = !modulePromise;
    const initStarted = metricNow();
    let QuickJS: QuickJSWASMModule;
    try { pending = getModule(); QuickJS = await beforeDeadline(pending, deadlineAt, options?.signal); }
    finally { metrics.engineInitMs = metricElapsed(initStarted); }
    enteredCore = true;
    const result = await executeSandbox(QuickJS, input, capabilities, { ...options, deadlineAt, clock: "io-coarse" });
    return { ...result, metrics: { ...result.metrics, ...metrics, adapterTotalMs: metricElapsed(adapterStarted) } };
  } catch (error) {
    // A native WASM abort or cleanup failure can leave the shared module unusable.
    // Ordinary guest errors are returned as values and do not reach this branch.
    if (!(error instanceof AdapterDeadline) && !(error instanceof AdapterCancelled) && modulePromise === pending) modulePromise = undefined;
    return {
      success: false,
      executionState: enteredCore ? "unknown" : "not_started",
      error: error instanceof AdapterCancelled ? { code: "EXECUTION_CANCELLED", message: "执行请求已取消。" } : error instanceof AdapterDeadline ? { code: "EXECUTION_TIMEOUT", message: "函数运行环境超过宿主截止时间。" } : { code: "RUNTIME_ERROR", message: "函数运行环境发生异常，已重置环境，请重试。" },
      durationMs: Math.max(0, Date.now() - startedAt),
      logs: [],
      logsTruncated: false,
      metrics: { ...metrics, adapterTotalMs: metricElapsed(adapterStarted) },
    };
  } finally { closeCapabilities(options); activeExecutions--; }
}
export async function validateCloudflare(code: string, options?: SandboxExecutionOptions): Promise<SandboxValidation> {
  const adapterStarted = metricNow();
  const deadlineAt = Math.min(options?.deadlineAt ?? Infinity, Date.now() + 6000);
  const metrics: ExecutionMetrics = { clock: "io-coarse" };
  if (options?.signal?.aborted) return { valid: false, executionState: "not_started", error: { code: "EXECUTION_CANCELLED", message: "执行请求已取消。" }, metrics };
  if (activeExecutions >= CLOUDFLARE_EXECUTION_CONCURRENCY) return { valid: false, executionState: "not_started", error: { code: "EXECUTION_BUSY", message: "验证槽位已满，请稍后重试。" }, metrics };
  activeExecutions++;
  let pending: Promise<QuickJSWASMModule> | undefined;
  try {
    metrics.engineCold = !modulePromise;
    const initStarted = metricNow();
    let QuickJS: QuickJSWASMModule;
    try { pending = getModule(); QuickJS = await beforeDeadline(pending, deadlineAt, options?.signal); }
    finally { metrics.engineInitMs = metricElapsed(initStarted); }
    const result = validateSandboxCode(QuickJS, code, { ...options, deadlineAt, clock: "io-coarse" });
    return { ...result, metrics: { ...result.metrics, ...metrics, adapterTotalMs: metricElapsed(adapterStarted) } };
  } catch (error) {
    if (!(error instanceof AdapterDeadline) && !(error instanceof AdapterCancelled) && modulePromise === pending) modulePromise = undefined;
    return {
      valid: false,
      executionState: "not_started",
      error: error instanceof AdapterCancelled ? { code: "EXECUTION_CANCELLED", message: "执行请求已取消。" } : error instanceof AdapterDeadline ? { code: "EXECUTION_TIMEOUT", message: "函数验证超过宿主截止时间。" } : { code: "RUNTIME_ERROR", message: "函数验证环境发生异常，已重置环境，请重试。" },
      metrics: { ...metrics, adapterTotalMs: metricElapsed(adapterStarted) },
    };
  } finally { activeExecutions--; }
}
