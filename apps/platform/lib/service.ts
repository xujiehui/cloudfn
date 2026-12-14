import type { SqlDatabase, SqlValue } from "./database";
import { templates } from "./templates";
import type { SandboxExecutionOptions, SandboxInput, SandboxResult } from "./sandbox-types";
import type { JsonValue } from "./sandbox-types";
import type { SandboxCapabilities, StorageEnvironment, StorageRequest } from "./storage-types";
import { createStorageService, StorageError, STORAGE_LIMITS } from "./storage";
import { FILE_LIMITS } from "./file-types";
import type { FileObjectStore } from "./file-store";
import { createFileService } from "./file-service";
import { handleFileRequest } from "./file-http";
import type { ExecutionMetrics, InvocationPerformance, PerformanceClock } from "./performance-types";

export interface ServiceDependencies {
  db: SqlDatabase;
  ownerId: string;
  execute: (input: SandboxInput, capabilities?: SandboxCapabilities, options?: SandboxExecutionOptions) => Promise<SandboxResult>;
  validate: (code: string, options?: SandboxExecutionOptions) => Promise<{ valid: boolean; error?: { code: string; message: string } }> | { valid: boolean; error?: { code: string; message: string } };
  deploymentMode?: "hosted" | "selfhost";
  fileStore?: FileObjectStore;
  fileUploadsEnabled?: boolean;
  /** Trusted tenant-aware response paths; never derived from guest output. */
  routePrefix?: string;
  requestPath?: string;
  visibility?: "metadata" | "developer" | "admin";
  audit?: { tenantId: string; actorId: string; actorType: "user" | "service_account" };
}

const MAX_CODE = 65_536;
const MAX_INPUT = 65_536;
const MAX_REQUEST = 196_608;
const MAX_FUNCTIONS = 50;
const MAX_VERSIONS = 100;
const LOG_RETENTION = 1000;
const encoder = new TextEncoder();
const FN_SELECT = `SELECT id, name, description, draft_code AS draftCode, revision, active_version AS activeVersion, invocation_count AS invocationCount, success_count AS successCount, last_invoked_at AS lastInvokedAt, created_at AS createdAt, updated_at AS updatedAt FROM functions`;
const PUBLISHED_SELECT = `SELECT f.id, f.name, f.active_version AS activeVersion, v.id AS versionId, v.version, v.code
  FROM functions f LEFT JOIN function_versions v ON v.function_id=f.id AND v.version=f.active_version
  WHERE f.owner_id=? AND f.name=?`;
const LOG_SELECT = `SELECT id, function_id AS functionId, function_name AS functionName, version, status, duration_ms AS durationMs, trigger, input, output, error, error_code AS errorCode, logs, logs_truncated AS logsTruncated, performance, tenant_id AS tenantId, actor_id AS actorId, actor_type AS actorType, created_at AS createdAt FROM invocations`;
const LOG_PRUNE_SQL = `DELETE FROM invocations WHERE owner_id=? AND (created_at,id)<(
  SELECT created_at,id FROM invocations WHERE owner_id=? ORDER BY created_at DESC,id DESC LIMIT 1 OFFSET ${LOG_RETENTION - 1})`;

interface FunctionRow { id: string; name: string; description: string; draftCode: string; revision: number; activeVersion: number | null; invocationCount: number; successCount: number; lastInvokedAt: string | null; createdAt: string; updatedAt: string }
interface PublishedFunctionRow { id: string; name: string; activeVersion: number | null; versionId: string | null; version: number | null; code: string | null }
interface VersionRow { id: string; version: number; code: string; createdAt: string }
interface LogRow { id: string; input: string; output: string | null; logs: string; performance: string | null; [key: string]: unknown }

interface InvocationTrace {
  clock: PerformanceClock;
  now(): number;
  startedAt: number;
  codeLoadMs: number;
  database: { calls: number; statements: number };
}
const milliseconds = (value: number) => Math.round(Math.max(0, value) * 1000) / 1000;
function observeInvocation(deps: ServiceDependencies): { deps: ServiceDependencies; trace: InvocationTrace } {
  const monotonic = deps.deploymentMode === "selfhost" && typeof globalThis.performance?.now === "function";
  const now = monotonic ? globalThis.performance.now.bind(globalThis.performance) : Date.now;
  const trace: InvocationTrace = { clock: monotonic ? "monotonic" : "io-coarse", now, startedAt: now(), codeLoadMs: 0, database: { calls: 0, statements: 0 } };
  const submitted = (statements = 1) => { trace.database.calls++; trace.database.statements += statements; };
  const database = deps.db;
  const db: SqlDatabase = {
    first: <T>(sql: string, params?: SqlValue[]) => { submitted(); return database.first<T>(sql, params); },
    all: <T>(sql: string, params?: SqlValue[]) => { submitted(); return database.all<T>(sql, params); },
    run: (sql, params) => { submitted(); return database.run(sql, params); },
    batch: statements => { submitted(statements.length); return database.batch(statements); },
  };
  return { deps: { ...deps, db }, trace };
}
function executionMetrics(value: unknown): ExecutionMetrics | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.clock !== "monotonic" && raw.clock !== "io-coarse") return undefined;
  const result: ExecutionMetrics = { clock: raw.clock };
  for (const field of ["staticValidationMs", "sandboxInitMs", "moduleEvalMs", "handlerMs", "cleanupMs", "vmTotalMs", "engineInitMs", "workerInitMs", "adapterTotalMs", "queueWaitMs", "leaseAcquireMs", "leaseReleaseMs"] as const) {
    if (typeof raw[field] === "number" && Number.isFinite(raw[field]) && raw[field] >= 0) result[field] = milliseconds(raw[field]);
  }
  for (const field of ["validationCacheHit", "engineCold", "workerReused"] as const) if (typeof raw[field] === "boolean") result[field] = raw[field];
  return result;
}
function storedPerformance(value: string | null): InvocationPerformance | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as InvocationPerformance;
    return parsed?.version === 1 && parsed.capturedAt === "before-log" ? parsed : null;
  } catch { return null; }
}
function serverTiming(performance: InvocationPerformance): string {
  const timing = performance.timings, completion = performance.completion;
  return [
    `code_load;dur=${timing.codeLoadMs}`, `rate_limit;dur=${timing.rateLimitMs}`, `execute;dur=${timing.executeMs}`,
    `before_log;dur=${timing.beforeLogMs}`,
    ...(performance.execution?.queueWaitMs === undefined ? [] : [`queue_wait;dur=${performance.execution.queueWaitMs}`]),
    ...(completion ? [`log_commit;dur=${completion.logCommitMs}`, `response_ready;dur=${completion.responseReadyMs}`] : []),
    `db_calls;desc="${completion?.dbCalls ?? performance.database.calls}"`,
    `db_statements;desc="${completion?.dbStatements ?? performance.database.statements}"`,
    `clock;desc="${performance.clock}"`,
  ].join(", ");
}

class ServiceError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
function json(data: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra } });
}
function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ServiceError(400, "INVALID_BODY", "请求体必须是 JSON 对象。");
  return value as Record<string, unknown>;
}
function textField(value: unknown, field: string, max: number, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && !value.trim()) || encoder.encode(value).length > max) throw new ServiceError(400, "INVALID_FIELD", `${field} 不能为空且不能超过 ${max} 字节。`);
  return value;
}
function expectedRevision(body: Record<string, unknown>, fn: FunctionRow): number {
  if (body.expectedRevision === undefined) return fn.revision;
  if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0) throw new ServiceError(400, "INVALID_REVISION", "草稿修订号无效。");
  return Number(body.expectedRevision);
}
function storageEnvironment(value: unknown): StorageEnvironment {
  if (value !== "test" && value !== "production") throw new ServiceError(400, "INVALID_ENVIRONMENT", "请选择 test 或 production 数据环境。");
  return value;
}
async function readJSON(request: Request, max = MAX_REQUEST): Promise<unknown> {
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) { await reader.cancel(); throw new ServiceError(413, "PAYLOAD_TOO_LARGE", "请求数据超过大小限制。"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (total === 0) return {};
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
  catch { throw new ServiceError(400, "INVALID_JSON", "请求数据不是有效的 UTF-8 JSON。"); }
}
async function getFunction(deps: ServiceDependencies, id: string) {
  const fn = await deps.db.first<FunctionRow>(`${FN_SELECT} WHERE id = ? AND owner_id = ?`, [id, deps.ownerId]);
  if (!fn) throw new ServiceError(404, "FUNCTION_NOT_FOUND", "函数不存在或无权访问。");
  return fn;
}
function visibleFunction(fn: FunctionRow, visibility: ServiceDependencies["visibility"]) {
  if (visibility !== "metadata") return fn;
  const { draftCode: _draft, ...metadata } = fn;
  return metadata;
}
function decodeLog(row: LogRow) {
  return { ...row, input: JSON.parse(row.input), output: row.output === null ? null : JSON.parse(row.output), logs: JSON.parse(row.logs), logsTruncated: Boolean(row.logsTruncated), performance: storedPerformance(row.performance) };
}
async function getStats(deps: ServiceDependencies) {
  const row = await deps.db.first<{ functionCount: number; publishedCount: number; invocationCount: number; successCount: number }>(
    `SELECT COUNT(*) AS functionCount, COALESCE(SUM(CASE WHEN active_version IS NOT NULL THEN 1 ELSE 0 END), 0) AS publishedCount, COALESCE(SUM(invocation_count), 0) AS invocationCount, COALESCE(SUM(success_count), 0) AS successCount FROM functions WHERE owner_id = ?`, [deps.ownerId]);
  const stats = row ?? { functionCount: 0, publishedCount: 0, invocationCount: 0, successCount: 0 };
  return { functionCount: stats.functionCount, publishedCount: stats.publishedCount, invocationCount: stats.invocationCount, successRate: stats.invocationCount ? Math.round(stats.successCount / stats.invocationCount * 1000) / 10 : null };
}
async function takeRateLimit(deps: ServiceDependencies, group: string, maximum: number) {
  const bucket = Math.floor(Date.now() / 60_000);
  const result = await deps.db.run(`INSERT INTO rate_limits (key, bucket, hits) VALUES (?, ?, 1) ON CONFLICT(key) DO UPDATE SET hits = CASE WHEN rate_limits.bucket = excluded.bucket THEN rate_limits.hits + 1 ELSE 1 END, bucket = excluded.bucket WHERE rate_limits.bucket <> excluded.bucket OR rate_limits.hits < ?`, [`${deps.ownerId}:${group}`, bucket, maximum]);
  if (!result.changes) throw new ServiceError(429, "RATE_LIMITED", `操作过于频繁，请稍后重试（每分钟最多 ${maximum} 次）。`);
}
async function invoke(deps: ServiceDependencies, fn: Pick<FunctionRow, "id" | "name">, code: string, event: unknown, version: number | null, trigger: "test" | "http", trace: InvocationTrace, httpRequest = trigger === "http") {
  const input = JSON.stringify(event ?? null);
  if (encoder.encode(input).length > MAX_INPUT) throw new ServiceError(413, "PAYLOAD_TOO_LARGE", "函数输入不能超过 64 KiB。");
  const rateStarted = trace.now();
  await takeRateLimit(deps, "invoke", 60);
  const rateLimitMs = milliseconds(trace.now() - rateStarted);
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const environment = trigger === "test" ? "test" : "production";
  const storage = createStorageService(deps.db, { ownerId: deps.ownerId, functionId: fn.id, environment });
  const files = deps.fileStore ? createFileService(deps.db, deps.fileStore,
    { ownerId: deps.ownerId, functionId: fn.id, environment }, { uploadsEnabled: deps.fileUploadsEnabled, routePrefix: deps.routePrefix }) : undefined;
  let result: SandboxResult;
  const executeStarted = trace.now();
  try {
    result = await deps.execute({ code, event: event ?? null, invocationId: id, functionName: fn.name, version, environment, timeoutMs: 1000, wallTimeoutMs: 5000 }, { storage: request => storage.dispatch(request), ...(files ? { files: files.dispatch } : {}) }, { closeCapabilities: () => { storage.close(); files?.close(); } });
  } finally { storage.close(); files?.close(); }
  const executeMs = milliseconds(trace.now() - executeStarted);
  if (httpRequest && result.success && result.output && typeof result.output === "object" && !Array.isArray(result.output) && Object.hasOwn(result.output, "statusCode")) {
    const statusCode = result.output.statusCode;
    if (!Number.isInteger(statusCode) || Number(statusCode) < 200 || Number(statusCode) > 599) {
      result.success = false;
      result.error = { code: "INVALID_HTTP_STATUS", message: "函数返回的 statusCode 必须是 200 至 599 的整数。" };
      delete result.output;
    }
  }
  const output = result.success ? JSON.stringify(result.output ?? null) : null;
  const status = result.success ? "success" : "error";
  const execution = executionMetrics(result.metrics);
  const performance: InvocationPerformance = {
    version: 1, clock: trace.clock, capturedAt: "before-log",
    timings: { codeLoadMs: trace.codeLoadMs, rateLimitMs, executeMs, beforeLogMs: milliseconds(trace.now() - trace.startedAt) },
    database: { ...trace.database }, ...(execution ? { execution } : {}),
  };
  const invocation = { id, functionId: fn.id, functionName: fn.name, version, status, executionState: result.executionState ?? (result.success ? "completed" : "unknown"), durationMs: result.durationMs, createdAt, trigger, input: event ?? null, output: result.output ?? null, error: result.error?.message ?? null, errorCode: result.error?.code ?? null, logs: result.logs, logsTruncated: result.logsTruncated, performance, ...(deps.audit ?? {}) };
  const logStarted = trace.now();
  await deps.db.batch([
    { sql: `INSERT INTO invocations (id, function_id, owner_id, function_name, version, status, duration_ms, trigger, input, output, error, error_code, logs, logs_truncated, performance, created_at, tenant_id, actor_id, actor_type) SELECT ?, id, owner_id, name, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM functions WHERE id = ? AND owner_id = ?`, params: [id, version, status, result.durationMs, trigger, input, output, result.error?.message ?? null, result.error?.code ?? null, JSON.stringify(result.logs), result.logsTruncated ? 1 : 0, JSON.stringify(performance), createdAt, deps.audit?.tenantId ?? null, deps.audit?.actorId ?? null, deps.audit?.actorType ?? null, fn.id, deps.ownerId] },
    { sql: `UPDATE functions SET invocation_count = invocation_count + 1, success_count = success_count + ?, last_invoked_at = ? WHERE id = ? AND owner_id = ?`, params: [result.success ? 1 : 0, createdAt, fn.id, deps.ownerId] },
    { sql: LOG_PRUNE_SQL, params: [deps.ownerId, deps.ownerId] },
  ]);
  // The persisted snapshot intentionally excludes this completion data: a
  // second write solely to record the first write's duration would distort it.
  performance.completion = {
    logCommitMs: milliseconds(trace.now() - logStarted), responseReadyMs: milliseconds(trace.now() - trace.startedAt),
    dbCalls: trace.database.calls, dbStatements: trace.database.statements,
  };
  return invocation;
}
function httpOutput(invocation: Awaited<ReturnType<typeof invoke>>): Response {
  const headers: Record<string, string> = { "x-cloudfn-invocation-id": invocation.id, "x-cloudfn-version": String(invocation.version), "server-timing": serverTiming(invocation.performance), "x-cloudfn-execution-state": invocation.executionState, "x-cloudfn-response-source": invocation.status === "error" ? "platform" : "function" };
  if (invocation.status === "error") {
    const storageStatus: Record<string, number> = { STORAGE_CONFLICT: 409, STORAGE_QUOTA_EXCEEDED: 413, STORAGE_VALUE_TOO_LARGE: 413, STORAGE_REQUEST_TOO_LARGE: 413, STORAGE_OPERATION_LIMIT: 429, STORAGE_CONCURRENCY_LIMIT: 429, STORAGE_INVALID_REQUEST: 400, STORAGE_INVALID_KEY: 400, STORAGE_INVALID_VALUE: 400, STORAGE_INVALID_REVISION: 400, STORAGE_INVALID_CURSOR: 400, STORAGE_NAMESPACE_NOT_FOUND: 404, STORAGE_UNAVAILABLE: 503 };
    const fileStatus: Record<string, number> = {
      FILE_NOT_FOUND: 404, FILE_FORBIDDEN: 403, FILE_INVALID_REQUEST: 400, FILE_INVALID_CURSOR: 400,
      FILE_CONFLICT: 409, FILE_NOT_READY: 409, IDEMPOTENCY_CONFLICT: 409,
      FILE_STORAGE_UNAVAILABLE: 503, FILE_UPLOADS_DISABLED: 503, FILE_CLOSED: 503,
      FILE_OPERATION_LIMIT: 429, FILE_CONCURRENCY_LIMIT: 429, FILE_RATE_LIMIT: 429,
      FILE_TOO_LARGE: 413, FILE_QUOTA_EXCEEDED: 413, FILE_SIZE_MISMATCH: 413,
      FILE_TYPE_MISMATCH: 415, FILE_REQUEST_TOO_LARGE: 413, FILE_RESPONSE_TOO_LARGE: 413,
      FILE_INVALID_RESPONSE: 502, UPLOAD_EXPIRED: 410, UPLOAD_CANCELLED: 409,
    };
    const status = invocation.errorCode === "INVALID_HTTP_STATUS" ? 502 : ["EXECUTION_BUSY", "QUEUE_TIMEOUT", "SERVICE_STOPPING"].includes(invocation.errorCode ?? "") ? 503 : invocation.errorCode === "EXECUTION_CANCELLED" ? 499 : invocation.errorCode === "EXECUTION_LIMIT" || invocation.errorCode?.includes("TIMEOUT") ? 504 : storageStatus[invocation.errorCode ?? ""] ?? fileStatus[invocation.errorCode ?? ""] ?? 500;
    if (status === 503 && invocation.executionState === "not_started") headers["retry-after"] = "1";
    return json({ error: { code: invocation.errorCode, message: invocation.error }, invocationId: invocation.id, source: "cloudfn", executionState: invocation.executionState }, status, headers);
  }
  const output = invocation.output;
  if (output && typeof output === "object" && !Array.isArray(output) && Object.hasOwn(output, "statusCode")) {
    const response = output as { statusCode: unknown; body?: unknown };
    if (!Number.isInteger(response.statusCode) || Number(response.statusCode) < 200 || Number(response.statusCode) > 599) return json({ error: { code: "INVALID_HTTP_STATUS", message: "函数返回的 statusCode 必须是 200 至 599 的整数。" }, invocationId: invocation.id }, 502, headers);
    const status = Number(response.statusCode);
    if (status === 204 || status === 205 || status === 304) return new Response(null, { status, headers: { ...headers, "cache-control": "no-store" } });
    return json(response.body ?? null, status, headers);
  }
  return json(output, 200, headers);
}

export async function handleService(request: Request, deps: ServiceDependencies): Promise<Response> {
  try {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");
    if (path === "/api/health" && request.method === "GET") return json({ ok: true, service: "CloudFn Lite", version: "0.7.0" });
    if (!deps.ownerId) throw new ServiceError(401, "UNAUTHORIZED", "请先登录后再访问云函数服务。");
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) throw new ServiceError(403, "CROSS_ORIGIN", "不允许跨站写入请求。");
    }
    const fileResponse = await handleFileRequest(request, { db: deps.db, store: deps.fileStore, ownerId: deps.ownerId, uploadsEnabled: deps.fileUploadsEnabled, routePrefix: deps.routePrefix, tenantId: deps.audit?.tenantId });
    if (fileResponse) return fileResponse;
    if (path === "/api/functions" && request.method === "GET") {
      const functions = await deps.db.all<FunctionRow>(`${FN_SELECT} WHERE owner_id = ? ORDER BY updated_at DESC, id DESC`, [deps.ownerId]);
      return json({ functions: functions.map(fn => visibleFunction(fn, deps.visibility)), stats: await getStats(deps), deploymentMode: deps.deploymentMode ?? "hosted", runtime: { name: "QuickJS", memoryMb: 24, maxCodeBytes: MAX_CODE, maxPayloadBytes: MAX_INPUT, timeoutMs: 1000, wallTimeoutMs: 5000, maxFunctions: MAX_FUNCTIONS, maxVersions: MAX_VERSIONS, maxCallsPerMinute: 60, retainedLogs: LOG_RETENTION, storage: STORAGE_LIMITS, files: { enabled: !!deps.fileStore, uploadsEnabled: !!deps.fileStore && deps.fileUploadsEnabled !== false, methods: ["get", "list", "createUpload", "getUpload", "cancelUpload"], limits: FILE_LIMITS } } });
    }
    if (path === "/api/functions" && request.method === "POST") {
      const body = requireObject(await readJSON(request));
      const name = textField(body.name, "函数名", 48).trim();
      if (!/^[a-z][a-z0-9-]{1,47}$/.test(name)) throw new ServiceError(400, "INVALID_NAME", "函数名须为 2–48 位小写字母、数字或连字符，且以字母开头。");
      const description = body.description === undefined ? "" : textField(body.description, "描述", 1000, true).trim();
      const template = typeof body.template === "string" && Object.hasOwn(templates, body.template) ? body.template as keyof typeof templates : "hello";
      const code = body.code === undefined ? templates[template] : textField(body.code, "代码", MAX_CODE);
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const result = await deps.db.run(`INSERT INTO functions (id, owner_id, name, description, draft_code, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM functions WHERE owner_id = ?) < ?`, [id, deps.ownerId, name, description, code, now, now, deps.ownerId, MAX_FUNCTIONS]);
      if (!result.changes) throw new ServiceError(409, "FUNCTION_LIMIT", `最多支持 ${MAX_FUNCTIONS} 个函数。`);
      return json({ function: await getFunction(deps, id) }, 201);
    }
    if (path === "/api/logs" && request.method === "GET") {
      const logs = await deps.db.all<LogRow>(`${LOG_SELECT} WHERE owner_id = ?${deps.visibility === "developer" ? " AND trigger='test'" : ""} ORDER BY created_at DESC, id DESC LIMIT 100`, [deps.ownerId]);
      return json({ logs: logs.map(decodeLog), stats: await getStats(deps) });
    }
    if (path === "/api/export" && request.method === "GET") {
      const functions = await deps.db.all<FunctionRow>(`${FN_SELECT} WHERE owner_id = ? ORDER BY name`, [deps.ownerId]);
      const versions = await deps.db.all(`SELECT v.id, v.function_id AS functionId, v.version, v.code, v.created_at AS createdAt FROM function_versions v JOIN functions f ON f.id = v.function_id WHERE f.owner_id = ? ORDER BY f.name, v.version`, [deps.ownerId]);
      return json({ format: "cloudfn-export-v1", exportedAt: new Date().toISOString(), functions, versions }, 200, { "content-disposition": 'attachment; filename="cloudfn-export.json"' });
    }
    const storageMatch = path.match(/^\/api\/functions\/([^/]+)\/storage(?:\/(item|export))?$/);
    if (storageMatch) {
      const fn = await getFunction(deps, decodeURIComponent(storageMatch[1]));
      const action = storageMatch[2];
      const body = ["PUT", "DELETE"].includes(request.method) ? requireObject(await readJSON(request, MAX_INPUT)) : undefined;
      const environment = storageEnvironment(body ? body.environment : url.searchParams.get("environment") ?? "test");
      const storage = createStorageService(deps.db, { ownerId: deps.ownerId, functionId: fn.id, environment });
      try {
        if (!action && request.method === "GET") {
          const page = await storage.dispatch({ op: "list", prefix: url.searchParams.get("prefix") ?? "", cursor: url.searchParams.get("cursor") || null, limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : STORAGE_LIMITS.listLimit });
          return json({ ...(page as Record<string, JsonValue>), stats: await storage.stats(), limits: STORAGE_LIMITS, environment });
        }
        if (action === "item" && request.method === "GET") {
          return json({ item: await storage.dispatch({ op: "get", key: url.searchParams.get("key") ?? "" }), environment });
        }
        if (action === "item" && (request.method === "PUT" || request.method === "DELETE")) {
          await takeRateLimit(deps, "storage-write", 120);
          const input = body!;
          const command = { op: request.method === "PUT" ? "set" : "delete", key: input.key, ...(request.method === "PUT" ? { value: input.value } : {}), ...(Object.hasOwn(input, "ifRevision") ? { ifRevision: input.ifRevision } : {}) } as StorageRequest;
          const result = await storage.dispatch(command);
          return json(request.method === "PUT" ? { item: result } : { deleted: result });
        }
        if (action === "export" && request.method === "GET") {
          return json({ format: "cloudfn-data-v1", exportedAt: new Date().toISOString(), function: { id: fn.id, name: fn.name }, environment, data: await storage.exportData() }, 200, { "content-disposition": `attachment; filename="${fn.name}-${environment}-data.json"` });
        }
        throw new ServiceError(405, "METHOD_NOT_ALLOWED", "此存储接口不支持该请求方法。");
      } finally { storage.close(); }
    }
    const match = path.match(/^\/api\/functions\/([^/]+)(?:\/(publish|rollback|test|invoke|export))?$/);
    if (match) {
      const action = match[2];
      const observed = (action === "test" && request.method === "POST") || (action === "invoke" && ["GET", "POST"].includes(request.method)) ? observeInvocation(deps) : undefined;
      const loadStarted = observed?.trace.now();
      const fn = await getFunction(observed?.deps ?? deps, decodeURIComponent(match[1]));
      if (observed) observed.trace.codeLoadMs = milliseconds(observed.trace.now() - loadStarted!);
      if (!action && request.method === "GET") {
        const versions = await deps.db.all<VersionRow>(`SELECT id, version, ${!deps.visibility || deps.visibility === "admin" ? "code, " : ""}created_at AS createdAt FROM function_versions WHERE function_id = ? ORDER BY version DESC`, [fn.id]);
        const logs = deps.visibility === "metadata" ? [] : await deps.db.all<LogRow>(`${LOG_SELECT} WHERE function_id = ? AND owner_id = ?${deps.visibility === "developer" ? " AND trigger='test'" : ""} ORDER BY created_at DESC, id DESC LIMIT 50`, [fn.id, deps.ownerId]);
        return json({ function: visibleFunction(fn, deps.visibility), versions: versions.map(v => ({ ...v, active: v.version === fn.activeVersion })), logs: logs.map(decodeLog) });
      }
      if (!action && request.method === "PATCH") {
        const body = requireObject(await readJSON(request));
        const code = body.draftCode === undefined ? fn.draftCode : textField(body.draftCode, "代码", MAX_CODE);
        const description = body.description === undefined ? fn.description : textField(body.description, "描述", 1000, true);
        const updated = await deps.db.run(`UPDATE functions SET draft_code = ?, description = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND owner_id = ? AND revision = ?`, [code, description, new Date().toISOString(), fn.id, deps.ownerId, expectedRevision(body, fn)]);
        if (!updated.changes) throw new ServiceError(409, "CONFLICT", "草稿已在其他页面更新。请保留当前代码，刷新后再合并保存。");
        return json({ function: await getFunction(deps, fn.id) });
      }
      if (!action && request.method === "DELETE") {
        const deleted = await deps.db.run(`DELETE FROM functions WHERE id = ? AND owner_id = ? AND NOT EXISTS (SELECT 1 FROM function_data WHERE function_id = functions.id) AND NOT EXISTS (SELECT 1 FROM file_objects WHERE function_id = functions.id)`, [fn.id, deps.ownerId]);
        if (!deleted.changes) {
          await getFunction(deps, fn.id);
          const files = await deps.db.first(`SELECT 1 FROM file_objects WHERE function_id = ? AND owner_id = ? LIMIT 1`, [fn.id, deps.ownerId]);
          if (files) throw new ServiceError(409, "FILES_NOT_EMPTY", "函数仍有测试或生产文件、上传会话或待清理对象。请到文件存储页下载备份并删除、清理后再删除函数。");
          throw new ServiceError(409, "STORAGE_NOT_EMPTY", "函数仍有测试或生产数据。请先到数据存储页导出并逐项删除，再删除函数。");
        }
        return json({ ok: true });
      }
      if (action === "publish" && request.method === "POST") {
        await takeRateLimit(deps, "publish", 20);
        const body = requireObject(await readJSON(request));
        const code = body.code === undefined ? fn.draftCode : textField(body.code, "代码", MAX_CODE);
        const revision = expectedRevision(body, fn);
        if (revision !== fn.revision) throw new ServiceError(409, "CONFLICT", "草稿已在其他页面更新。请保留当前代码，刷新后再发布。");
        const validation = await deps.validate(code);
        if (!validation.valid) throw new ServiceError(["EXECUTION_BUSY", "QUEUE_TIMEOUT", "SERVICE_STOPPING"].includes(validation.error?.code ?? "") ? 503 : validation.error?.code === "EXECUTION_CANCELLED" ? 499 : validation.error?.code?.includes("TIMEOUT") ? 504 : 422, validation.error?.code ?? "INVALID_CODE", validation.error?.message ?? "函数代码校验失败。");
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        await deps.db.batch([
          { sql: `INSERT INTO function_versions (id, function_id, version, code, created_at) SELECT ?, ?, COALESCE(MAX(version), 0) + 1, ?, ? FROM function_versions WHERE function_id = ? HAVING COUNT(*) < ? AND EXISTS (SELECT 1 FROM functions WHERE id = ? AND owner_id = ? AND revision = ?)`, params: [id, fn.id, code, now, fn.id, MAX_VERSIONS, fn.id, deps.ownerId, revision] },
          { sql: `UPDATE functions SET active_version = (SELECT version FROM function_versions WHERE id = ?), draft_code = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND owner_id = ? AND EXISTS (SELECT 1 FROM function_versions WHERE id = ?)`, params: [id, code, now, fn.id, deps.ownerId, id] },
        ]);
        const version = await deps.db.first<VersionRow>(`SELECT id, version, code, created_at AS createdAt FROM function_versions WHERE id = ?`, [id]);
        if (!version) {
          const current = await getFunction(deps, fn.id);
          if (current.revision !== revision) throw new ServiceError(409, "CONFLICT", "草稿已在其他页面更新。请保留当前代码，刷新后再发布。");
          throw new ServiceError(409, "VERSION_LIMIT", `每个函数最多保留 ${MAX_VERSIONS} 个版本。请导出后创建新函数。`);
        }
        const publishedFunction = await getFunction(deps, fn.id);
        return json({ version: { ...version, active: version.version === publishedFunction.activeVersion }, function: publishedFunction }, 201);
      }
      if (action === "rollback" && request.method === "POST") {
        const body = requireObject(await readJSON(request));
        if (!Number.isSafeInteger(body.version) || Number(body.version) < 1) throw new ServiceError(400, "INVALID_VERSION", "请选择有效的历史版本。");
        const version = await deps.db.first<VersionRow>(`SELECT id, version, code, created_at AS createdAt FROM function_versions WHERE function_id = ? AND version = ?`, [fn.id, Number(body.version)]);
        if (!version) throw new ServiceError(404, "VERSION_NOT_FOUND", "历史版本不存在。");
        await deps.db.run(`UPDATE functions SET active_version = ?, updated_at = ? WHERE id = ? AND owner_id = ?`, [version.version, new Date().toISOString(), fn.id, deps.ownerId]);
        return json({ function: await getFunction(deps, fn.id) });
      }
      if (action === "test" && request.method === "POST") {
        const body = requireObject(await readJSON(request));
        const code = body.code === undefined ? fn.draftCode : textField(body.code, "代码", MAX_CODE);
        const invocation = await invoke(observed!.deps, fn, code, body.event ?? {}, null, "test", observed!.trace);
        return json({ invocation }, 200, { "server-timing": serverTiming(invocation.performance) });
      }
      if (action === "invoke" && ["GET", "POST"].includes(request.method)) {
        const environment = storageEnvironment(url.searchParams.get("environment") ?? "production");
        if (fn.activeVersion === null) throw new ServiceError(409, "NOT_PUBLISHED", "函数尚未发布。请先发布一个版本。");
        const version = await observed!.deps.db.first<VersionRow>(`SELECT id, version, code, created_at AS createdAt FROM function_versions WHERE function_id=? AND version=?`, [fn.id, fn.activeVersion]);
        if (!version) throw new ServiceError(503, "VERSION_UNAVAILABLE", "已发布版本暂不可用。");
        const body = request.method === "POST" ? await readJSON(request, MAX_INPUT) : null;
        const headers: Record<string, string> = {};
        for (const key of ["content-type", "accept", "user-agent"]) { const value = request.headers.get(key); if (value) headers[key] = value; }
        const event = { type: "http", method: request.method, path: deps.requestPath ?? url.pathname, query: Object.fromEntries(url.searchParams), headers, body };
        return httpOutput(await invoke(observed!.deps, fn, version.code, event, version.version, environment === "test" ? "test" : "http", observed!.trace, true));
      }
      if (action === "export" && request.method === "GET") {
        const versions = await deps.db.all<VersionRow>(`SELECT id, version, code, created_at AS createdAt FROM function_versions WHERE function_id = ? ORDER BY version`, [fn.id]);
        return json({ format: "cloudfn-function-v1", exportedAt: new Date().toISOString(), function: fn, versions }, 200, { "content-disposition": `attachment; filename="${fn.name}.json"` });
      }
      throw new ServiceError(405, "METHOD_NOT_ALLOWED", "此接口不支持该请求方法。");
    }
    const publicMatch = path.match(/^\/f\/([a-z][a-z0-9-]{1,47})$/);
    if (publicMatch) {
      if (!["GET", "POST"].includes(request.method)) throw new ServiceError(405, "METHOD_NOT_ALLOWED", "函数入口支持 GET 和 POST。");
      const observed = observeInvocation(deps);
      const loadStarted = observed.trace.now();
      const fn = await observed.deps.db.first<PublishedFunctionRow>(PUBLISHED_SELECT, [deps.ownerId, publicMatch[1]]);
      observed.trace.codeLoadMs = milliseconds(observed.trace.now() - loadStarted);
      if (!fn) throw new ServiceError(404, "FUNCTION_NOT_FOUND", "函数不存在。");
      if (fn.activeVersion === null) throw new ServiceError(409, "NOT_PUBLISHED", "函数尚未发布。请先发布一个版本。");
      if (fn.versionId === null || fn.version === null || fn.code === null) throw new ServiceError(503, "VERSION_UNAVAILABLE", "已发布版本暂不可用。");
      const body = request.method === "POST" ? await readJSON(request, MAX_INPUT) : null;
      const headers: Record<string, string> = {};
      for (const key of ["content-type", "accept", "user-agent"]) { const value = request.headers.get(key); if (value) headers[key] = value; }
      const event = { type: "http", method: request.method, path: deps.requestPath ?? url.pathname, query: Object.fromEntries(url.searchParams), headers, body };
      return httpOutput(await invoke(observed.deps, fn, fn.code, event, fn.version, "http", observed.trace));
    }
    throw new ServiceError(404, "NOT_FOUND", "接口不存在。");
  } catch (error) {
    if (error instanceof StorageError) return json({ error: { code: error.code, message: error.message } }, error.status);
    if (error instanceof ServiceError) {
      const admission = ["RATE_LIMITED", "EXECUTION_BUSY", "QUEUE_TIMEOUT", "SERVICE_STOPPING", "EXECUTION_CANCELLED"].includes(error.code);
      return json({ error: { code: error.code, message: error.message }, ...(admission ? { source: "cloudfn", executionState: "not_started" } : {}) }, error.status,
        { ...(error.status === 429 ? { "retry-after": "60" } : admission && error.status === 503 ? { "retry-after": "1" } : {}), ...(admission ? { "x-cloudfn-response-source": "platform", "x-cloudfn-execution-state": "not_started" } : {}) });
    }
    if (error instanceof URIError) return json({ error: { code: "INVALID_PATH", message: "接口路径无效。" } }, 400);
    if (error instanceof Error && /UNIQUE constraint failed.*functions/.test(error.message)) return json({ error: { code: "NAME_EXISTS", message: "这个函数名已经存在，请换一个名称。" } }, 409);
    console.error("cloudfn.service", error instanceof Error ? error.message : "Unknown error");
    return json({ error: { code: "INTERNAL_ERROR", message: "服务暂时不可用，请稍后重试。" } }, 500);
  }
}
