/** Millisecond timings are host generated; Workers may expose a coarse I/O clock. */
export type PerformanceClock = "monotonic" | "io-coarse";

export interface ExecutionMetrics {
  clock: PerformanceClock;
  validationCacheHit?: boolean;
  staticValidationMs?: number;
  sandboxInitMs?: number;
  moduleEvalMs?: number;
  handlerMs?: number;
  cleanupMs?: number;
  vmTotalMs?: number;
  engineCold?: boolean;
  engineInitMs?: number;
  workerReused?: boolean;
  workerInitMs?: number;
  adapterTotalMs?: number;
  /** Separate queue time; it does not consume the dispatched execution budget. */
  queueWaitMs?: number;
  leaseAcquireMs?: number;
  leaseReleaseMs?: number;
}

export interface InvocationPerformance {
  version: 1;
  clock: PerformanceClock;
  /** The persisted snapshot ends before submitting the invocation log batch. */
  capturedAt: "before-log";
  timings: {
    codeLoadMs: number;
    rateLimitMs: number;
    executeMs: number;
    beforeLogMs: number;
  };
  /** Logical database interface calls and SQL statements submitted before logging. */
  database: { calls: number; statements: number };
  execution?: ExecutionMetrics;
  /** Current response only. It is deliberately not written back into the log. */
  completion?: {
    logCommitMs: number;
    responseReadyMs: number;
    dbCalls: number;
    dbStatements: number;
  };
}
