/** Public results are shared. Execution jobs and trusted options belong to the host. */
export type { JsonValue } from "@cloudfn/contracts/common";
export * from "@cloudfn/contracts/performance";
export * from "@cloudfn/contracts/sandbox";
import type { PerformanceClock } from "@cloudfn/contracts/performance";

export interface SandboxInput {
  code: string;
  event: unknown;
  invocationId: string;
  functionName: string;
  version: string | number | null;
  /** Informational only. The trusted storage capability owns the actual scope. */
  environment?: "test" | "production";
  /** CPU/instruction budget; time spent waiting for host I/O is excluded. */
  timeoutMs?: number;
  /** Overall execution deadline, including storage I/O. */
  wallTimeoutMs?: number;
}

/** Trusted adapter options. These are never read from a guest event or output. */
export interface SandboxExecutionOptions {
  clock?: PerformanceClock;
  /** Performance instrumentation only; execution budgets continue to use Date.now. */
  now?: () => number;
  /** Host-selected tenant/policy namespace. Never read from guest input. */
  cachePartition?: string;
  /** Absolute host deadline, including adapter startup and engine initialization. */
  deadlineAt?: number;
  /** Host-only finalizer. Adapters must not serialize this into a worker job. */
  closeCapabilities?: () => void;
  /** Host-only cancellation. Never structured-clone an AbortSignal into a worker. */
  signal?: AbortSignal;
}

