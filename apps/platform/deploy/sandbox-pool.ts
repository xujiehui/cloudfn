import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { parseFileRequestJson, parseStorageRequestJson, SANDBOX_LIMITS, sanitizeFileError, sanitizeStorageError, serializeFileResponse, serializeStorageResponse } from "../lib/sandbox-core";
import type { SandboxExecutionOptions, SandboxExecutionState, SandboxInput, SandboxResult, SandboxValidation } from "../lib/sandbox-types";
import type { SandboxCapabilities, StorageRequest } from "../lib/storage-types";
import type { FileRequest } from "../lib/file-types";
import type { ExecutionMetrics } from "../lib/performance-types";

type Task = ({ kind: "execute"; input: SandboxInput } | { kind: "validate"; code: string }) & { options?: Pick<SandboxExecutionOptions, "cachePartition" | "deadlineAt"> };
interface Job {
  id: string; task: Task; capabilities?: SandboxCapabilities; settled: boolean;
  timer: ReturnType<typeof setTimeout>; startedAt: number; calls: number;
  seen: Set<string>; inflight: Set<string>;
  posted: boolean; signal?: AbortSignal; onAbort?: () => void; closeCapabilities?: () => void;
  resolve: (value: unknown) => void; reject: (error: Error) => void;
}
interface Slot {
  index: number; generation: number; worker: Worker; startedAt: number;
  initialized: boolean; retired: boolean; completed: number; initMs: number; engineInitMs: number;
  ready: Promise<void>; resolveReady: () => void; rejectReady: (error: Error) => void;
  startupTimer: ReturnType<typeof setTimeout>; termination?: Promise<void>; job?: Job;
}
class PoolFailure extends Error {
  constructor(code: string, readonly executionState: SandboxExecutionState = "not_started") { super(code); }
}
export interface SandboxPoolOptions {
  /** Rotate a healthy engine after this many tasks; never reuse guest contexts. */
  maxTasksPerWorker?: number;
  startupTimeoutMs?: number;
  /** Trusted host/test configuration only; never derived from an invocation. */
  workerURL?: URL;
  mode?: "compiled" | "development";
}
export interface SandboxPoolSnapshot {
  capacity: number; closed: boolean; mode: "compiled" | "development" | "custom";
  ready: number; busy: number; starting: number; workersStarted: number; workersRetired: number; tasksCompleted: number;
  slots: Array<{ index: number; generation: number; threadId: number; state: "starting" | "idle" | "busy" | "retiring"; tasksCompleted: number; startupMs: number; engineInitMs: number }>;
}

/** Fixed, prewarmed host threads; every task still creates and disposes a fresh VM. */
export class SandboxPool {
  private readonly slots: Array<Slot | null>;
  private readonly allSlots = new Set<Slot>();
  private readonly generations: number[];
  private readonly workerURL: URL;
  private readonly mode: SandboxPoolSnapshot["mode"];
  private readonly maxTasksPerWorker: number;
  private readonly startupTimeoutMs: number;
  private closed = false;
  private startupFailure?: Error;
  private stopping?: Promise<void>;
  private startedCount = 0;
  private retiredCount = 0;
  private completedCount = 0;

  constructor(private readonly concurrency = 2, private readonly hardTimeoutMs = 6000, options: SandboxPoolOptions = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("INVALID_EXECUTION_CONCURRENCY");
    if (!Number.isFinite(hardTimeoutMs) || hardTimeoutMs < 1 || hardTimeoutMs > 60_000) throw new Error("INVALID_HARD_TIMEOUT");
    this.maxTasksPerWorker = options.maxTasksPerWorker ?? 200;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
    if (!Number.isInteger(this.maxTasksPerWorker) || this.maxTasksPerWorker < 1 || this.maxTasksPerWorker > 10_000) throw new Error("INVALID_WORKER_ROTATION");
    if (!Number.isInteger(this.startupTimeoutMs) || this.startupTimeoutMs < 1 || this.startupTimeoutMs > 30_000) throw new Error("INVALID_STARTUP_TIMEOUT");
    this.mode = options.workerURL ? "custom" : options.mode ?? (process.env.NODE_ENV === "production" ? "compiled" : "development");
    this.workerURL = options.workerURL ?? new URL(this.mode === "compiled" ? "../sandbox-dist/sandbox-worker.mjs" : "./sandbox-worker.mjs", import.meta.url);
    if (this.mode === "compiled" && !existsSync(this.workerURL)) throw new Error("SANDBOX_BUILD_MISSING: run node deploy/build-sandbox.mjs");
    this.slots = Array.from({ length: concurrency }, () => null);
    this.generations = Array.from({ length: concurrency }, () => 0);
    for (let index = 0; index < concurrency && !this.closed; index++) this.spawn(index);
  }

  /** The listener waits for all engines. Old callers can execute immediately. */
  async ready(): Promise<void> {
    if (this.closed) throw this.startupFailure ?? new Error("SERVICE_STOPPING");
    const slots = this.slots.filter((slot): slot is Slot => slot !== null);
    if (slots.length !== this.concurrency) throw new Error("RUNTIME_INIT_FAILED");
    await Promise.all(slots.map(slot => slot.ready));
    if (this.closed) throw this.startupFailure ?? new Error("SERVICE_STOPPING");
  }

  /** Internal diagnostics contain only lifecycle counters, never job data. */
  snapshot(): SandboxPoolSnapshot {
    const slots = [...this.allSlots];
    return { capacity: this.concurrency, closed: this.closed, mode: this.mode,
      ready: slots.filter(slot => slot.initialized && !slot.retired).length,
      busy: slots.filter(slot => !!slot.job && !slot.job.settled).length,
      starting: slots.filter(slot => !slot.initialized && !slot.retired).length,
      workersStarted: this.startedCount, workersRetired: this.retiredCount, tasksCompleted: this.completedCount,
      slots: slots.map(slot => ({ index: slot.index, generation: slot.generation, threadId: slot.worker.threadId,
        state: slot.retired ? "retiring" : slot.job ? "busy" : slot.initialized ? "idle" : "starting", tasksCompleted: slot.completed, startupMs: slot.initMs, engineInitMs: slot.engineInitMs })) };
  }

  private spawn(index: number): void {
    if (this.closed) return;
    const startedAt = performance.now();
    try {
      const generation = ++this.generations[index];
      const worker = new Worker(this.workerURL, {
        workerData: { protocol: 1, slot: index, generation },
        resourceLimits: { maxOldGenerationSizeMb: 64, stackSizeMb: 4 }, execArgv: [],
        // Worker threads host the VM and require no cloud/admin/OIDC secrets.
        env: { NODE_ENV: process.env.NODE_ENV === "production" ? "production" : "development", TZ: "UTC", LANG: "C.UTF-8" },
      });
      let resolveReady!: () => void; let rejectReady!: (error: Error) => void;
      const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      void ready.catch(() => {});
      const slot: Slot = { index, generation, worker, startedAt, initialized: false, retired: false, completed: 0, initMs: 0, engineInitMs: 0,
        ready, resolveReady, rejectReady, startupTimer: setTimeout(() => {
          if (!slot.initialized && !slot.retired && this.slots[index] === slot) this.failStartup(new Error("RUNTIME_INIT_TIMEOUT"));
        }, this.startupTimeoutMs) };
      this.slots[index] = slot; this.allSlots.add(slot); this.startedCount++;
      worker.on("message", message => this.message(slot, message));
      worker.once("error", () => this.workerFailed(slot, "RUNTIME_ERROR"));
      worker.once("exit", () => this.workerFailed(slot, "RUNTIME_EXIT"));
    } catch { this.failStartup(new Error("RUNTIME_INIT_FAILED")); }
  }

  private failStartup(error: Error): void {
    if (this.closed) return;
    // A bad build/engine is not repaired by repeatedly starting more workers.
    this.startupFailure = error; this.closed = true;
    for (const slot of this.allSlots) {
      if (slot.job) this.finish(slot, error, undefined, true);
      else void this.retire(slot);
    }
  }

  private workerFailed(slot: Slot, code: string): void {
    if (slot.retired) return;
    if (!slot.initialized) { this.failStartup(new Error("RUNTIME_INIT_FAILED")); return; }
    if (slot.job) this.finish(slot, new Error(code), undefined, true);
    else void this.retire(slot);
  }

  private retire(slot: Slot): Promise<void> {
    if (slot.termination) return slot.termination;
    slot.retired = true; clearTimeout(slot.startupTimer); this.retiredCount++;
    slot.rejectReady(this.startupFailure ?? new Error(this.closed ? "SERVICE_STOPPING" : "RUNTIME_RETIRED"));
    slot.termination = slot.worker.terminate().then(() => {}, () => {}).then(() => {
      this.allSlots.delete(slot);
      if (this.slots[slot.index] === slot) this.slots[slot.index] = null;
      if (!this.closed) this.spawn(slot.index);
    });
    return slot.termination;
  }

  private finish(slot: Slot, error?: Error, value?: unknown, recycle = false): void {
    const job = slot.job;
    if (!job || job.settled) return;
    job.settled = true; clearTimeout(job.timer); job.inflight.clear(); job.seen.clear();
    if (job.onAbort) job.signal?.removeEventListener("abort", job.onAbort);
    // Revoke host grants before terminating the worker or releasing its slot.
    try { job.closeCapabilities?.(); } catch { /* Cleanup still must terminate/settle this job. */ }
    job.closeCapabilities = undefined;
    const failure = error ? new PoolFailure(error.message, job.posted ? "unknown" : "not_started") : undefined;
    slot.job = undefined; this.completedCount++;
    const deliver = () => {
      if (failure) job.reject(failure);
      else {
        if (job.task.kind === "execute" && value && typeof value === "object") {
          const result = value as SandboxResult;
          result.metrics = { ...(result.metrics ?? { clock: "monotonic" }), adapterTotalMs: Math.max(0, performance.now() - job.startedAt) };
        }
        job.resolve(value);
      }
    };
    if (recycle) void this.retire(slot).then(deliver);
    else { slot.worker.unref(); deliver(); }
  }

  private message(slot: Slot, message: unknown): void {
    if (slot.retired || this.closed || !message || typeof message !== "object") return;
    const data = message as Record<string, unknown>;
    if (data.kind === "boot_error") { this.failStartup(new Error("RUNTIME_INIT_FAILED")); return; }
    if (data.kind === "ready" && !slot.initialized) {
      if (data.protocol !== 1) { this.failStartup(new Error("RUNTIME_INIT_FAILED")); return; }
      slot.initialized = true; slot.initMs = Math.max(0, performance.now() - slot.startedAt); clearTimeout(slot.startupTimer);
      slot.engineInitMs = typeof data.engineInitMs === "number" && Number.isFinite(data.engineInitMs) && data.engineInitMs >= 0 ? data.engineInitMs : 0;
      slot.resolveReady(); if (!slot.job) slot.worker.unref(); return;
    }
    const job = slot.job;
    if (!slot.initialized || !job || job.settled || data.jobId !== job.id) return;
    if (data.kind === "result") {
      slot.completed++;
      if (data.ok === true && data.result && typeof data.result === "object") this.finish(slot, undefined, data.result, data.reusable !== true || slot.completed >= this.maxTasksPerWorker);
      else this.finish(slot, new Error("RUNTIME_ERROR"), undefined, true);
      return;
    }
    if (data.kind !== "storage_request" && data.kind !== "files_request") return;
    const kind = data.kind === "files_request" ? "files" : "storage";
    const prefix = kind === "files" ? "FILE" : "STORAGE";
    const id = data.requestId;
    if (typeof id !== "string" || !id.startsWith(job.id + "/") || id.length > 100) return;
    const live = () => !job.settled && !slot.retired && !this.closed && slot.job === job && (job.task.options?.deadlineAt === undefined || Date.now() < job.task.options.deadlineAt);
    const reply = (json: string) => {
      if (!live()) return;
      try { slot.worker.postMessage({ kind: `${kind}_response`, jobId: job.id, requestId: id, json }); }
      catch { this.finish(slot, new Error("RUNTIME_ERROR"), undefined, true); }
    };
    const rejectCapability = (error: unknown) => {
      if (live()) reply(JSON.stringify({ ok: false, error: kind === "files" ? sanitizeFileError(error) : sanitizeStorageError(error) }));
    };
    const failed = (error: unknown) => { job.inflight.delete(id); rejectCapability(error); };
    if (!live()) return;
    if (job.seen.has(id)) { rejectCapability({ code: `${prefix}_INVALID_REQUEST` }); return; }
    if (++job.calls > SANDBOX_LIMITS.storageCalls) { failed({ code: `${prefix}_OPERATION_LIMIT` }); return; }
    job.seen.add(id);
    const capability = kind === "files" ? job.capabilities?.files : job.capabilities?.storage;
    if (!capability || job.task.kind !== "execute") { failed({ code: kind === "files" ? "FILE_STORAGE_UNAVAILABLE" : "STORAGE_UNAVAILABLE" }); return; }
    if (job.inflight.size >= SANDBOX_LIMITS.storageInflight) { failed({ code: `${prefix}_CONCURRENCY_LIMIT` }); return; }
    let request: StorageRequest | FileRequest;
    try {
      if (typeof data.json !== "string") throw { code: `${prefix}_INVALID_REQUEST` };
      request = kind === "files" ? parseFileRequestJson(data.json) : parseStorageRequestJson(data.json);
    } catch (error) { failed(error); return; }
    job.inflight.add(id);
    try {
      const pending = kind === "files" ? job.capabilities!.files!(request as FileRequest) : job.capabilities!.storage!(request as StorageRequest);
      void Promise.resolve(pending).then(value => {
        job.inflight.delete(id); if (!live()) return;
        try { reply(kind === "files" ? serializeFileResponse(value) : serializeStorageResponse(value)); }
        catch (error) { failed(error); }
      }, failed);
    } catch (error) { failed(error); }
  }

  private run<T>(task: Task, capabilities?: SandboxCapabilities, options?: SandboxExecutionOptions): Promise<T> {
    const decline = (code: string) => {
      try { options?.closeCapabilities?.(); } catch { /* Do not permit a finalizer to reopen admission. */ }
      return Promise.reject<T>(new PoolFailure(code));
    };
    if (this.closed) return decline(this.startupFailure?.message ?? "SERVICE_STOPPING");
    if (options?.signal?.aborted) return decline("EXECUTION_CANCELLED");
    const deadlineAt = task.options?.deadlineAt;
    if (deadlineAt !== undefined && (!Number.isFinite(deadlineAt) || deadlineAt <= Date.now())) return decline("HARD_TIMEOUT");
    const hardTimeoutMs = deadlineAt === undefined ? this.hardTimeoutMs : Math.min(this.hardTimeoutMs, deadlineAt - Date.now());
    const slot = this.slots.find(item => item && !item.retired && !item.job);
    if (!slot) return decline("EXECUTION_BUSY");
    const waitedForStartup = !slot.initialized;
    // Reserve before awaiting startup: at most capacity callers can prewarm.
    return new Promise<T>((resolve, reject) => {
      const job: Job = { id: randomUUID(), task, capabilities, settled: false, posted: false, startedAt: performance.now(), calls: 0,
        signal: options?.signal, closeCapabilities: options?.closeCapabilities,
        seen: new Set(), inflight: new Set(), resolve: value => resolve(value as T), reject,
        timer: setTimeout(() => { if (slot.job === job && !job.settled) this.finish(slot, new Error("HARD_TIMEOUT"), undefined, true); }, hardTimeoutMs) };
      slot.job = job; slot.worker.ref();
      job.onAbort = () => { if (slot.job === job && !job.settled) this.finish(slot, new Error("EXECUTION_CANCELLED"), undefined, true); };
      job.signal?.addEventListener("abort", job.onAbort, { once: true });
      void slot.ready.then(() => {
        if (job.settled || slot.retired || this.closed || slot.job !== job) return;
        if (deadlineAt !== undefined && Date.now() >= deadlineAt) { this.finish(slot, new Error("HARD_TIMEOUT"), undefined, true); return; }
        try {
          slot.worker.postMessage({ kind: "job", jobId: job.id, task, waitedForStartup, readyWaitMs: waitedForStartup ? Math.max(0, performance.now() - job.startedAt) : 0,
            storageEnabled: task.kind === "execute" && !!capabilities?.storage, filesEnabled: task.kind === "execute" && !!capabilities?.files });
          job.posted = true;
        } catch { this.finish(slot, new Error("RUNTIME_ERROR"), undefined, true); }
      }, error => { if (!job.settled) this.finish(slot, error instanceof Error ? error : new Error("RUNTIME_INIT_FAILED"), undefined, true); });
    });
  }

  async execute(input: SandboxInput, capabilities?: SandboxCapabilities, options?: SandboxExecutionOptions): Promise<SandboxResult> {
    const started = Date.now(); const preciseStarted = performance.now();
    try { return await this.run<SandboxResult>({ kind: "execute", input, options: this.taskOptions(options) }, capabilities, options); }
    catch (error) {
      const code = error instanceof Error ? error.message : "RUNTIME_ERROR";
      const metrics: ExecutionMetrics = { clock: "monotonic", adapterTotalMs: Math.max(0, performance.now() - preciseStarted) };
      return { success: false, executionState: error instanceof PoolFailure ? error.executionState : "unknown", error: { code, message: code === "EXECUTION_BUSY" ? "执行槽位已满，请稍后重试。"
        : code === "EXECUTION_CANCELLED" ? "执行请求已取消，运行环境已终止。"
        : code === "HARD_TIMEOUT" ? "函数运行环境超过硬性截止时间，已终止。" : "函数运行环境未能完成本次执行。" },
        durationMs: Date.now() - started, logs: [], logsTruncated: false, metrics };
    }
  }

  private taskOptions(options?: SandboxExecutionOptions): Task["options"] {
    return options ? { cachePartition: options.cachePartition, deadlineAt: options.deadlineAt } : undefined;
  }

  async validate(code: string, options?: SandboxExecutionOptions): Promise<SandboxValidation> {
    try { return await this.run<SandboxValidation>({ kind: "validate", code, options: this.taskOptions(options) }, undefined, options); }
    catch (error) {
      const code = error instanceof Error ? error.message : "RUNTIME_ERROR";
      return { valid: false, executionState: error instanceof PoolFailure ? error.executionState : "unknown", error: { code, message: code === "EXECUTION_BUSY" ? "验证槽位已满，请稍后重试。" : "函数验证环境未能完成检查。" } };
    }
  }

  async shutdown(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.closed = true;
    const slots = [...this.allSlots];
    for (const slot of slots) if (slot.job) this.finish(slot, new Error("SERVICE_STOPPING"), undefined, true);
    this.stopping = Promise.allSettled(slots.map(slot => this.retire(slot))).then(() => {});
    return this.stopping;
  }
}
