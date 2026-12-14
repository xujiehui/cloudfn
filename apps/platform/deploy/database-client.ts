import { Worker } from "node:worker_threads";
import type { SqlDatabase, SqlStatement, SqlValue } from "../lib/database";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface DatabaseClientOptions {
  /** Trusted operator/test settings; never derived from an HTTP request. */
  maxOutstanding?: number;
  requestTimeoutMs?: number;
}

/** SQLite RPC is bounded and never exposes its SQL interface to guest code. */
export class DatabaseClient implements SqlDatabase {
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private readonly outstanding = new Set<number>();
  private readonly maxOutstanding: number;
  private readonly requestTimeoutMs: number;
  private timedOut = 0;
  private busy = 0;
  private nextId = 0;
  private closing = false;
  private closePromise?: Promise<void>;
  private failed = false;

  private constructor(filename: string, migrationDirectory: string, options: DatabaseClientOptions) {
    this.maxOutstanding = options.maxOutstanding ?? 256;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    if (!Number.isInteger(this.maxOutstanding) || this.maxOutstanding < 1 || this.maxOutstanding > 256
      || !Number.isInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 1 || this.requestTimeoutMs > 10_000) throw new Error("INVALID_DATABASE_CLIENT_CONFIGURATION");
    this.worker = new Worker(new URL("./database-worker.mjs", import.meta.url), {
      workerData: { filename, migrationDirectory },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 },
    });
    this.worker.on("message", message => {
      if (!Number.isSafeInteger(message?.id)) return;
      // Timeouts only stop callers waiting. Keep the slot until SQLite confirms
      // completion, so a blocked worker cannot accumulate an unbounded inbox.
      this.outstanding.delete(message.id);
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new Error(typeof message.error === "string" ? message.error : "DATABASE_ERROR"));
    });
    this.worker.on("error", () => this.fail(new Error("DATABASE_WORKER_FAILED")));
    this.worker.on("exit", () => this.fail(new Error("DATABASE_WORKER_EXITED")));
  }

  static async open(filename: string, migrationDirectory: string, options: DatabaseClientOptions = {}): Promise<DatabaseClient> {
    const client = new DatabaseClient(filename, migrationDirectory, options);
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          client.worker.off("message", onMessage);
          client.worker.off("error", onError);
          client.worker.off("exit", onExit);
          if (error) reject(error); else resolve();
        };
        const onMessage = (message: { ready?: boolean; error?: string }) => {
          if (message.ready === true) finish();
          else if (message.ready === false) finish(new Error(message.error ?? "DATABASE_START_FAILED"));
        };
        const onError = () => finish(new Error("DATABASE_WORKER_FAILED"));
        const onExit = () => finish(new Error("DATABASE_WORKER_EXITED"));
        const timer = setTimeout(() => finish(new Error("DATABASE_START_TIMEOUT")), 15_000);
        client.worker.on("message", onMessage);
        client.worker.once("error", onError);
        client.worker.once("exit", onExit);
      });
      return client;
    } catch (error) { await client.worker.terminate(); throw error; }
  }

  private fail(error: Error): void {
    this.failed = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.outstanding.clear();
  }

  private request<T>(operation: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (this.failed || (this.closing && operation !== "close")) return Promise.reject(new Error("DATABASE_CLOSED"));
    // A single reserved control message can drain/close a saturated worker.
    if (operation !== "close" && this.outstanding.size >= this.maxOutstanding) { this.busy++; return Promise.reject(new Error("DATABASE_BUSY")); }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.timedOut++;
        // A timed-out write may already be in progress. Never retry it here.
        reject(new Error("DATABASE_TIMEOUT"));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
      this.outstanding.add(id);
      try { this.worker.postMessage({ id, operation, ...payload }); }
      catch { clearTimeout(timer); this.pending.delete(id); this.outstanding.delete(id); reject(new Error("DATABASE_REQUEST_FAILED")); }
    });
  }

  all<T>(sql: string, params: SqlValue[] = []): Promise<T[]> { return this.request("all", { sql, params }); }
  first<T>(sql: string, params: SqlValue[] = []): Promise<T | null> { return this.request("first", { sql, params }); }
  run(sql: string, params: SqlValue[] = []): Promise<{ changes: number }> { return this.request("run", { sql, params }); }
  async batch(statements: SqlStatement[]): Promise<void> { await this.request("batch", { statements }); }

  snapshot() {
    return { outstanding: this.outstanding.size, waitingCallers: this.pending.size,
      limit: this.maxOutstanding, timedOut: this.timedOut, busy: this.busy, failed: this.failed, closing: this.closing };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      try { if (!this.failed) await this.request("close"); }
      finally { this.fail(new Error("DATABASE_CLOSED")); await this.worker.terminate(); }
    })();
    return this.closePromise;
  }
}
