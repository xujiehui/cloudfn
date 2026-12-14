import type { JsonValue } from "./common.js";
import type { ExecutionMetrics } from "./performance.js";

export type SandboxLogLevel = "debug" | "info" | "warn" | "error";
/** Host evidence only. A guest-supplied error code cannot establish retry safety. */
export type SandboxExecutionState = "not_started" | "started" | "unknown" | "completed";

export interface SandboxLog {
  level: SandboxLogLevel;
  message: string;
  timestamp: string;
}

export interface SandboxError {
  code: string;
  message: string;
}

export interface SandboxResult {
  success: boolean;
  executionState?: SandboxExecutionState;
  output?: JsonValue;
  error?: SandboxError;
  durationMs: number;
  logs: SandboxLog[];
  logsTruncated: boolean;
  metrics?: ExecutionMetrics;
}

export interface SandboxValidation {
  valid: boolean;
  executionState?: SandboxExecutionState;
  error?: SandboxError;
  metrics?: ExecutionMetrics;
}
