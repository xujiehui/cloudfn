import type { QuickJSContext, QuickJSDeferredPromise, QuickJSHandle, QuickJSRuntime, QuickJSWASMModule } from "quickjs-emscripten-core";
import { parse, version as acornVersion } from "acorn";
import type { ExecutionMetrics, JsonValue, SandboxError, SandboxExecutionOptions, SandboxExecutionState, SandboxInput, SandboxLog, SandboxLogLevel, SandboxResult, SandboxValidation } from "./sandbox-types";
import type { SandboxCapabilities, StorageRequest } from "./storage-types";
import { FILE_LIMITS, type FileRequest } from "./file-types";

export type { ExecutionMetrics, SandboxExecutionOptions, SandboxInput, SandboxResult, SandboxValidation, SandboxLog, SandboxError } from "./sandbox-types";

/** Guest limits, not a claim about the total memory/CPU of the hosting Worker. */
export const SANDBOX_LIMITS = Object.freeze({
  sourceBytes: 64 * 1024,
  inputBytes: 64 * 1024,
  outputBytes: 64 * 1024,
  memoryBytes: 24 * 1024 * 1024,
  // Keep guest stack well below the Emscripten/WASM stack to fail in QuickJS
  // instead of trapping in WASM and leaving runtime cleanup inconsistent.
  stackBytes: 128 * 1024,
  logLineBytes: 2048,
  logBytes: 16 * 1024,
  logEntries: 100,
  pendingJobs: 1024,
  defaultTimeoutMs: 1000,
  maxTimeoutMs: 2000,
  defaultWallTimeoutMs: 5000,
  maxWallTimeoutMs: 5000,
  // One combined budget covers JSON storage, file metadata and upload sessions.
  storageCalls: 20,
  storageInflight: 4,
  storageRequestBytes: 64 * 1024,
  storageResponseBytes: 64 * 1024,
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const now = () => Date.now();

class SandboxFault extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "SandboxFault";
  }
}

function fail(code: string, message: string): SandboxFault {
  return new SandboxFault(code, message);
}

function limitText(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  if (maxBytes < 3) return "";
  let cut = maxBytes - 3;
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--;
  return decoder.decode(bytes.subarray(0, cut)) + "…";
}

function checkCode(code: string): number {
  if (typeof code !== "string" || !code.trim()) throw fail("INVALID_SOURCE", "请输入函数代码。");
  const bytes = encoder.encode(code).byteLength;
  if (bytes > SANDBOX_LIMITS.sourceBytes) throw fail("SOURCE_TOO_LARGE", "函数代码不能超过 64 KiB。");
  return bytes;
}

interface AstNode { type: string; [key: string]: unknown }

function isNode(value: unknown): value is AstNode {
  return !!value && typeof value === "object" && typeof (value as AstNode).type === "string";
}

function nodeName(value: unknown): string | undefined {
  if (!isNode(value)) return undefined;
  return typeof value.name === "string" ? value.name : typeof value.value === "string" ? value.value : undefined;
}

/** Parse the supported source contract without running any user statements. */
function validateSourceShape(code: string): void {
  let tree: AstNode;
  try { tree = parse(code, { ecmaVersion: "latest", sourceType: "module" }) as unknown as AstNode; }
  catch (error) {
    if (error instanceof SyntaxError) throw fail("SYNTAX_ERROR", limitText(`JavaScript 语法错误：${error.message}`, 1024));
    throw fail("SOURCE_TOO_COMPLEX", "代码嵌套过深或过于复杂，请简化后重试。");
  }

  // An iterative traversal also catches dynamic import inside an unused branch.
  // String literals and comments containing the word import are unaffected.
  const pending: AstNode[] = [tree];
  let visited = 0;
  while (pending.length) {
    const node = pending.pop()!;
    if (++visited > 20000) throw fail("SOURCE_TOO_COMPLEX", "代码节点超过首版限制，请简化后重试。");
    if (node.type === "ImportDeclaration" || node.type === "ImportExpression" || node.type === "ExportAllDeclaration" || (node.type === "ExportNamedDeclaration" && node.source)) {
      throw fail("IMPORTS_DISABLED", "首版暂不支持 import、npm 依赖或外部模块。");
    }
    for (const value of Object.values(node)) {
      if (isNode(value)) pending.push(value);
      else if (Array.isArray(value)) for (const child of value) if (isNode(child)) pending.push(child);
    }
  }

  const callableBindings = new Set<string>();
  let exportedHandler: string | undefined;
  for (const statement of tree.body as AstNode[]) {
    const exported = statement.type === "ExportNamedDeclaration";
    const declaration = exported ? statement.declaration : statement;
    if (isNode(declaration)) {
      if (declaration.type === "FunctionDeclaration" && !declaration.generator) {
        const name = nodeName(declaration.id);
        if (name) callableBindings.add(name);
        if (exported && name === "handler") exportedHandler = name;
      }
      if (declaration.type === "VariableDeclaration") {
        for (const binding of declaration.declarations as AstNode[]) {
          const name = nodeName(binding.id);
          const init = binding.init;
          if (name && isNode(init) && (init.type === "ArrowFunctionExpression" || (init.type === "FunctionExpression" && !init.generator))) callableBindings.add(name);
          if (exported && name === "handler") exportedHandler = name;
        }
      }
    }
    if (exported) for (const specifier of statement.specifiers as AstNode[]) {
      if (nodeName(specifier.exported) === "handler") exportedHandler = nodeName(specifier.local);
    }
  }
  if (!exportedHandler || !callableBindings.has(exportedHandler)) {
    throw fail("HANDLER_MISSING", "请直接声明并导出 handler 函数，例如 export async function handler(event, context) { ... }。");
  }
}

/** Bump the contract version whenever the static allow/deny rules change. */
export const SOURCE_VALIDATION_POLICY_VERSION = `cloudfn-static-source-v1/acorn-${acornVersion}/module-latest/imports-disabled/direct-handler`;
export const SOURCE_VALIDATION_CACHE_LIMITS = Object.freeze({ entries: 128, sourceBytes: 2 * 1024 * 1024 });
export const TENANT_VALIDATION_CACHE_LIMITS = Object.freeze({ entries: 32, sourceBytes: 512 * 1024 });

/** Only static success is retained: no AST, VM handles, guest data or capabilities. */
export class SourceValidationCache {
  private readonly approved = new Map<string, { bytes: number; partition: string }>();
  private sourceBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  validate(code: string, policyVersion = SOURCE_VALIDATION_POLICY_VERSION, partition = ""): boolean {
    // Always enforce the source boundary, including on a cache hit. The optional
    // policy namespace is host-only and permits isolated policy rollover tests.
    const bytes = checkCode(code);
    if (!/^[A-Za-z0-9_.:/@=-]{1,200}$/.test(policyVersion)) throw new TypeError("Invalid static validation policy version");
    if (typeof partition !== "string" || partition.length > 200 || /[\u0000-\u001f]/.test(partition)) throw new TypeError("Invalid static validation cache partition");
    const key = partition + "\0" + policyVersion + "\0" + code;
    const cached = this.approved.get(key);
    if (cached !== undefined) {
      this.hits++;
      this.approved.delete(key);
      this.approved.set(key, cached);
      return true;
    }
    this.misses++;
    validateSourceShape(code);
    const remove = (key: string) => {
      this.sourceBytes -= this.approved.get(key)!.bytes;
      this.approved.delete(key);
      this.evictions++;
    };
    // Tenant partitions share one global budget; no per-tenant cache can grow
    // without bound. The empty namespace preserves the internal single-scope API.
    if (partition) {
      const entries = [...this.approved].filter(([, item]) => item.partition === partition);
      let partitionBytes = entries.reduce((total, [, item]) => total + item.bytes, 0);
      while (entries.length >= TENANT_VALIDATION_CACHE_LIMITS.entries || partitionBytes + bytes > TENANT_VALIDATION_CACHE_LIMITS.sourceBytes) {
        const oldest = entries.shift();
        if (!oldest) break;
        partitionBytes -= oldest[1].bytes;
        remove(oldest[0]);
      }
    }
    while (this.approved.size >= SOURCE_VALIDATION_CACHE_LIMITS.entries || this.sourceBytes + bytes > SOURCE_VALIDATION_CACHE_LIMITS.sourceBytes) {
      const oldest = this.approved.keys().next().value;
      if (oldest === undefined) break;
      remove(oldest);
    }
    this.approved.set(key, { bytes, partition });
    this.sourceBytes += bytes;
    return false;
  }

  stats() {
    return Object.freeze({ entries: this.approved.size, sourceBytes: this.sourceBytes, hits: this.hits, misses: this.misses, evictions: this.evictions });
  }

  reset(): void {
    this.approved.clear();
    this.sourceBytes = this.hits = this.misses = this.evictions = 0;
  }
}

const sourceValidationCache = new SourceValidationCache();

/** Aggregate counters only: callers cannot enumerate cached source text. */
export function getSourceValidationCacheStats() {
  return Object.freeze({ ...sourceValidationCache.stats(), policyVersion: SOURCE_VALIDATION_POLICY_VERSION, parserVersion: acornVersion });
}

export function resetSourceValidationCache(): void { sourceValidationCache.reset(); }

function absoluteDeadline(options: SandboxExecutionOptions | undefined, fallback: number): number {
  if (options?.signal?.aborted) throw fail("EXECUTION_CANCELLED", "执行请求已取消。");
  const supplied = options?.deadlineAt;
  if (supplied !== undefined && (!Number.isFinite(supplied) || supplied <= now())) throw fail("EXECUTION_TIMEOUT", "执行超过宿主截止时间，已终止本次沙箱。");
  const deadline = supplied === undefined ? fallback : Math.min(fallback, supplied);
  if (now() >= deadline) throw fail("EXECUTION_TIMEOUT", "执行超过宿主截止时间，已终止本次沙箱。");
  return deadline;
}

function createMetrics(options?: SandboxExecutionOptions) {
  const metrics: ExecutionMetrics = { clock: options?.clock === "io-coarse" ? "io-coarse" : "monotonic" };
  const readClock = options?.now ?? (() => performance.now());
  // Instrumentation must never replace the budget clock or fail an invocation.
  const read = () => {
    try { const value = readClock(); return Number.isFinite(value) ? value : 0; }
    catch { return 0; }
  };
  const elapsed = (started: number) => {
    const difference = read() - started;
    return Number.isFinite(difference) ? Math.max(0, difference) : 0;
  };
  return { metrics, read, elapsed, started: read() };
}

// Only these public codes and fixed messages may cross the host/guest boundary.
// Backend exceptions can contain SQL, credentials or host paths in their message.
const STORAGE_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  STORAGE_INVALID_REQUEST: "存储请求格式不正确。",
  STORAGE_INVALID_KEY: "存储键或前缀格式不正确。",
  STORAGE_INVALID_VALUE: "存储值必须是可序列化的 JSON。",
  STORAGE_VALUE_TOO_LARGE: "存储值超过大小限制。",
  STORAGE_INVALID_REVISION: "存储版本条件格式不正确。",
  STORAGE_INVALID_CURSOR: "存储分页游标无效或已失效。",
  STORAGE_CONFLICT: "存储版本冲突，请重新读取后重试。",
  STORAGE_QUOTA_EXCEEDED: "存储空间或键数量已达到限额。",
  STORAGE_OPERATION_LIMIT: "本次执行的存储与文件操作合计已达到 20 次限额。",
  STORAGE_NAMESPACE_NOT_FOUND: "存储空间不存在。",
  STORAGE_UNAVAILABLE: "本次执行未提供可用的存储能力。",
  STORAGE_CLOSED: "本次执行已结束，存储能力已关闭。",
  STORAGE_CONCURRENCY_LIMIT: "同时等待的存储与文件操作不能超过 4 个。",
  STORAGE_REQUEST_TOO_LARGE: "存储请求不能超过 64 KiB。",
  STORAGE_RESPONSE_TOO_LARGE: "存储返回结果不能超过 64 KiB，请缩小查询范围。",
  STORAGE_INVALID_RESPONSE: "存储服务返回了无效的 JSON 结果。",
});

const FILE_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  FILE_INVALID_REQUEST: "文件操作参数格式不正确。",
  FILE_INVALID_CURSOR: "文件分页游标无效或已失效。",
  FILE_NOT_FOUND: "当前空间中未找到该文件或上传会话。",
  FILE_CLOSED: "本次执行已结束，文件能力已关闭。",
  FILE_FORBIDDEN: "当前服务密钥没有此文件操作权限。",
  FILE_STORAGE_UNAVAILABLE: "本次执行未提供可用的文件能力。",
  FILE_OPERATION_LIMIT: "本次执行的存储与文件操作合计已达到 20 次限额。",
  FILE_CONCURRENCY_LIMIT: "同时等待的存储与文件操作不能超过 4 个。",
  FILE_REQUEST_TOO_LARGE: "文件操作请求不能超过 64 KiB。",
  FILE_RESPONSE_TOO_LARGE: "文件操作结果不能超过 64 KiB，请缩小查询范围。",
  FILE_INVALID_RESPONSE: "文件服务返回了无效的 JSON 结果。",
  FILE_CONFLICT: "文件状态已经变化，请重新查询。",
  FILE_RATE_LIMIT: "文件操作过于频繁，或上传并发数量已达到限额。",
  FILE_UPLOADS_DISABLED: "当前暂停创建新上传会话，已有会话仍可查询或取消。",
  FILE_TOO_LARGE: "单个文件不能超过 10 MiB。",
  FILE_QUOTA_EXCEEDED: "文件容量或文件数量已达到账户上限。",
  IDEMPOTENCY_CONFLICT: "相同 requestId 已用于不同上传参数，请使用新的 requestId。",
  FILE_NOT_READY: "文件尚未完成上传或正在清理。",
  FILE_CONTENT_MISSING: "文件内容暂不可用，请检查上传状态或联系管理员。",
  FILE_SIZE_MISMATCH: "实际文件大小与声明不一致。",
  FILE_TYPE_MISMATCH: "文件内容与声明的类型不匹配。",
  UPLOAD_IN_PROGRESS: "该上传会话已开始或结束，请查询上传状态。",
  UPLOAD_CANCELLED: "上传已取消，请查询上传状态。",
  UPLOAD_TIMEOUT: "上传超过时限，请查询上传状态后重试。",
});

function isFileCode(code: unknown): code is string {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(FILE_ERROR_MESSAGES, code);
}

/** Only allow public codes and fixed messages across either capability bridge. */
export function sanitizeFileError(error: unknown): SandboxError {
  let code = "FILE_STORAGE_UNAVAILABLE";
  try {
    const value = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
    if (isFileCode(value)) code = value;
  } catch { /* Never expose arbitrary host error objects. */ }
  return { code, message: FILE_ERROR_MESSAGES[code] };
}

function fileErrorJson(error: unknown): string {
  return JSON.stringify({ ok: false, error: sanitizeFileError(error) });
}

function isStorageCode(code: unknown): code is string {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(STORAGE_ERROR_MESSAGES, code);
}

/** Shared with the Node RPC supervisor; never forwards a host error message. */
export function sanitizeStorageError(error: unknown): SandboxError {
  let code = "STORAGE_UNAVAILABLE";
  try {
    const value = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
    if (isStorageCode(value)) code = value;
  } catch { /* An unexpected host error object is still reported safely. */ }
  return { code, message: STORAGE_ERROR_MESSAGES[code] };
}

function storageErrorJson(error: unknown): string {
  return JSON.stringify({ ok: false, error: sanitizeStorageError(error) });
}

/** Decode only primitive JSON and explicitly whitelist the public request fields. */
export function parseStorageRequestJson(json: string): StorageRequest {
  if (encoder.encode(json).byteLength > SANDBOX_LIMITS.storageRequestBytes) throw fail("STORAGE_REQUEST_TOO_LARGE", "");
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw fail("STORAGE_INVALID_REQUEST", ""); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw fail("STORAGE_INVALID_REQUEST", "");
  const request = value as Record<string, unknown>;
  const { op } = request;
  if (op !== "get" && op !== "set" && op !== "delete" && op !== "list") throw fail("STORAGE_INVALID_REQUEST", "");
  const allowed = op === "list" ? ["op", "prefix", "cursor", "limit"]
    : op === "set" ? ["op", "key", "value", "ifRevision"]
      : op === "delete" ? ["op", "key", "ifRevision"] : ["op", "key"];
  if (Object.keys(request).some(key => !allowed.includes(key))) throw fail("STORAGE_INVALID_REQUEST", "");
  if (op !== "list" && typeof request.key !== "string") throw fail("STORAGE_INVALID_KEY", "");
  if (op === "set" && !Object.prototype.hasOwnProperty.call(request, "value")) throw fail("STORAGE_INVALID_VALUE", "");
  if (request.ifRevision !== undefined && request.ifRevision !== null && typeof request.ifRevision !== "string") throw fail("STORAGE_INVALID_REVISION", "");
  if (request.prefix !== undefined && typeof request.prefix !== "string") throw fail("STORAGE_INVALID_KEY", "");
  if (request.cursor !== undefined && request.cursor !== null && typeof request.cursor !== "string") throw fail("STORAGE_INVALID_CURSOR", "");
  if (request.limit !== undefined && (typeof request.limit !== "number" || !Number.isFinite(request.limit))) throw fail("STORAGE_INVALID_REQUEST", "");
  return request as unknown as StorageRequest;
}

/** A bounded JSON envelope is the only host value injected into the guest. */
export function serializeStorageResponse(value: JsonValue): string {
  let json: string | undefined;
  try { json = JSON.stringify(value); } catch { throw fail("STORAGE_INVALID_RESPONSE", ""); }
  if (json === undefined) throw fail("STORAGE_INVALID_RESPONSE", "");
  const response = `{"ok":true,"value":${json}}`;
  if (encoder.encode(response).byteLength > SANDBOX_LIMITS.storageResponseBytes) throw fail("STORAGE_RESPONSE_TOO_LARGE", "");
  return response;
}

/** File calls carry only metadata and session identifiers, never scope or bytes. */
export function parseFileRequestJson(json: string): FileRequest {
  if (encoder.encode(json).byteLength > SANDBOX_LIMITS.storageRequestBytes) throw fail("FILE_REQUEST_TOO_LARGE", "");
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw fail("FILE_INVALID_REQUEST", ""); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw fail("FILE_INVALID_REQUEST", "");
  const request = value as Record<string, unknown>;
  const allowed = request.op === "get" ? ["op", "fileId"]
    : request.op === "list" ? ["op", "prefix", "cursor", "limit"]
      : request.op === "createUpload" ? ["op", "name", "size", "contentType", "requestId"]
        : request.op === "getUpload" || request.op === "cancelUpload" ? ["op", "uploadId"] : [];
  if (!allowed.length) throw fail("FILE_INVALID_REQUEST", "");
  if (Object.keys(request).some(key => !allowed.includes(key))) throw fail("FILE_INVALID_REQUEST", "");
  if (request.op === "get" && (typeof request.fileId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(request.fileId))) throw fail("FILE_INVALID_REQUEST", "");
  if ((request.op === "getUpload" || request.op === "cancelUpload") &&
      (typeof request.uploadId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(request.uploadId))) throw fail("FILE_INVALID_REQUEST", "");
  if (request.op === "createUpload") {
    if (typeof request.name !== "string") throw fail("FILE_INVALID_REQUEST", "");
    const name = request.name.normalize("NFC");
    if (!name.trim() || /[\u0000-\u001f\u007f/\\\ufffd]/.test(name) || !name.isWellFormed() ||
        encoder.encode(name).byteLength > FILE_LIMITS.nameBytes) throw fail("FILE_INVALID_REQUEST", "");
    request.name = name;
    if (typeof request.size !== "number" || !Number.isSafeInteger(request.size) || request.size < 0) throw fail("FILE_INVALID_REQUEST", "");
    if (request.size > FILE_LIMITS.fileBytes) throw fail("FILE_TOO_LARGE", "");
    if (typeof request.requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(request.requestId)) throw fail("FILE_INVALID_REQUEST", "");
    if (request.contentType !== undefined && (typeof request.contentType !== "string" || request.contentType.length > 100 ||
        !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(request.contentType))) throw fail("FILE_INVALID_REQUEST", "");
  }
  if (request.prefix !== undefined && (typeof request.prefix !== "string" || encoder.encode(request.prefix).byteLength > 200)) throw fail("FILE_INVALID_REQUEST", "");
  if (request.cursor !== undefined && request.cursor !== null && (typeof request.cursor !== "string" || !request.cursor || encoder.encode(request.cursor).byteLength > 2048)) throw fail("FILE_INVALID_CURSOR", "");
  if (request.limit !== undefined && (typeof request.limit !== "number" || !Number.isInteger(request.limit) || request.limit < 1 || request.limit > 50)) throw fail("FILE_INVALID_REQUEST", "");
  return request as unknown as FileRequest;
}

export function serializeFileResponse(value: JsonValue): string {
  let json: string | undefined;
  try { json = JSON.stringify(value); } catch { throw fail("FILE_INVALID_RESPONSE", ""); }
  if (json === undefined) throw fail("FILE_INVALID_RESPONSE", "");
  const response = `{"ok":true,"value":${json}}`;
  if (encoder.encode(response).byteLength > SANDBOX_LIMITS.storageResponseBytes) throw fail("FILE_RESPONSE_TOO_LARGE", "");
  return response;
}

/**
 * Only this bootstrap and guest source execute inside QuickJS. Trusted intrinsics
 * are captured before guest code can change globals. Values cross back to the
 * host as bounded primitive strings, never by dumping arbitrary guest objects.
 */
const BOOTSTRAP = `(emitLog, dispatchStorage, dispatchFiles) => {
  "use strict";
  const stringify = JSON.stringify.bind(JSON);
  const parse = JSON.parse.bind(JSON);
  const string = String;
  const freeze = Object.freeze;
  const slice = Function.prototype.call.bind(String.prototype.slice);
  const define = Object.defineProperty;
  const NativeError = Error;
  const create = Object.create;
  const getPrototype = Object.getPrototypeOf;
  const setPrototype = Object.setPrototypeOf;
  const descriptor = Object.getOwnPropertyDescriptor;
  const ownKeys = Reflect.ownKeys;
  const isArray = Array.isArray;
  const finite = Number.isFinite;
  const integer = Number.isInteger;
  const safeInteger = Number.isSafeInteger;
  const charCodeAt = Function.prototype.call.bind(String.prototype.charCodeAt);
  const normalizeString = Function.prototype.call.bind(String.prototype.normalize);
  const trimString = Function.prototype.call.bind(String.prototype.trim);
  const wellFormedString = Function.prototype.call.bind(String.prototype.isWellFormed);
  const testPattern = Function.prototype.call.bind(RegExp.prototype.test);
  const hasOwn = Function.prototype.call.bind(Object.prototype.hasOwnProperty);
  const objectPrototype = Object.prototype;
  const arrayPrototype = Array.prototype;

  function format(value) {
    try {
      if (typeof value === "string") return slice(value, 0, 2048);
      const json = stringify(value);
      return slice(json === undefined ? string(value) : json, 0, 2048);
    } catch (_) { return "[无法序列化的值]"; }
  }

  function logger(level) {
    return (...values) => {
      let message = "";
      for (let i = 0; i < values.length && i < 20; i++) {
        if (i) message += " ";
        message += format(values[i]);
        if (message.length > 2048) break;
      }
      emitLog(level, slice(message, 0, 2048));
    };
  }

  const log = freeze({
    debug: logger("debug"),
    info: logger("info"),
    log: logger("info"),
    warn: logger("warn"),
    error: logger("error")
  });
  define(globalThis, "console", { value: log, writable: false, configurable: false });

  function describe(error) {
    try {
      const name = error && typeof error.name === "string" ? error.name : "Error";
      const message = error && typeof error.message === "string" ? error.message : string(error);
      const code = error && typeof error.code === "string" ? slice(error.code, 0, 80) : undefined;
      const result = create(null);
      result.message = slice(name + ": " + message, 0, 1024);
      result.code = code;
      return stringify(result);
    } catch (_) { return '{"message":"函数抛出了无法读取的异常。"}'; }
  }

  function storageError(code, message) {
    const error = new NativeError(message);
    define(error, "code", { value: code, enumerable: true });
    return error;
  }

  function jsonValue(value, ancestors, depth) {
    if (depth > 64) throw storageError("STORAGE_INVALID_VALUE", "存储值的嵌套深度不能超过 64 层。");
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number") {
      if (finite(value)) return value;
      throw storageError("STORAGE_INVALID_VALUE", "存储数字必须是有限数值。");
    }
    if (typeof value !== "object") throw storageError("STORAGE_INVALID_VALUE", "存储值只能包含 JSON 类型。");
    for (let i = 0; i < depth; i++) {
      if (ancestors[i] === value) throw storageError("STORAGE_INVALID_VALUE", "存储值不能包含循环引用。");
    }
    ancestors[depth] = value;
    const array = isArray(value);
    const prototype = getPrototype(value);
    if (prototype !== null && prototype !== (array ? arrayPrototype : objectPrototype)) {
      throw storageError("STORAGE_INVALID_VALUE", "存储值只能包含普通对象和数组。");
    }
    const keys = ownKeys(value);
    let result;
    if (array) {
      const size = descriptor(value, "length");
      const length = size && size.value;
      if (!integer(length) || length < 0 || length > ${SANDBOX_LIMITS.storageRequestBytes / 2}) {
        throw storageError("STORAGE_INVALID_VALUE", "存储数组长度无效或超过大小限制。");
      }
      if (keys.length !== length + 1) throw storageError("STORAGE_INVALID_VALUE", "存储数组不能包含空洞或额外属性。");
      result = [];
      setPrototype(result, null);
      for (let i = 0; i < length; i++) {
        const entry = descriptor(value, string(i));
        if (!entry || !hasOwn(entry, "value") || !entry.enumerable) {
          throw storageError("STORAGE_INVALID_VALUE", "存储数组不能包含空洞或访问器。");
        }
        result[i] = jsonValue(entry.value, ancestors, depth + 1);
      }
    } else {
      result = create(null);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (typeof key !== "string") throw storageError("STORAGE_INVALID_VALUE", "存储对象不能包含 Symbol 键。");
        const entry = descriptor(value, key);
        if (!entry || !hasOwn(entry, "value") || !entry.enumerable) {
          throw storageError("STORAGE_INVALID_VALUE", "存储对象不能包含访问器或隐藏属性。");
        }
        result[key] = jsonValue(entry.value, ancestors, depth + 1);
      }
    }
    delete ancestors[depth];
    return result;
  }

  async function storageCall(op, key, value, options) {
    const request = create(null);
    request.op = op;
    if (op !== "list") {
      if (typeof key !== "string") throw storageError("STORAGE_INVALID_KEY", "存储键必须是字符串。");
      request.key = key;
    }
    if (op === "set") request.value = jsonValue(value, create(null), 0);
    if (op !== "get") {
      if (options === undefined) options = create(null);
      if (options === null || typeof options !== "object" || isArray(options)) {
        throw storageError("STORAGE_INVALID_REQUEST", "存储选项必须是对象。");
      }
      if (op === "list") {
        request.prefix = options.prefix;
        request.cursor = options.cursor;
        request.limit = options.limit;
        if (request.prefix !== undefined && typeof request.prefix !== "string") throw storageError("STORAGE_INVALID_KEY", "存储前缀必须是字符串。");
        if (request.cursor !== undefined && request.cursor !== null && typeof request.cursor !== "string") throw storageError("STORAGE_INVALID_CURSOR", "分页游标格式不正确。");
        if (request.limit !== undefined && (!integer(request.limit) || request.limit < 1)) throw storageError("STORAGE_INVALID_REQUEST", "分页数量必须是正整数。");
      } else {
        request.ifRevision = options.ifRevision;
        if (request.ifRevision !== undefined && request.ifRevision !== null && typeof request.ifRevision !== "string") {
          throw storageError("STORAGE_INVALID_REVISION", "存储版本条件必须是字符串或 null。");
        }
      }
    }
    let json;
    try { json = stringify(request); }
    catch (_) { throw storageError("STORAGE_INVALID_VALUE", "存储参数必须是可序列化的 JSON。"); }
    if (typeof json !== "string") throw storageError("STORAGE_INVALID_REQUEST", "存储请求格式不正确。");
    if (json.length > ${SANDBOX_LIMITS.storageRequestBytes}) throw storageError("STORAGE_REQUEST_TOO_LARGE", "存储请求不能超过 64 KiB。");
    const result = parse(await dispatchStorage(json));
    if (!result.ok) throw storageError(result.error.code, result.error.message);
    return result.value;
  }

  const storage = freeze({
    get: (key) => storageCall("get", key),
    set: (key, value, options) => storageCall("set", key, value, options),
    delete: (key, options) => storageCall("delete", key, undefined, options),
    list: (options) => storageCall("list", undefined, undefined, options)
  });

  function utf8Length(value) {
    let bytes = 0;
    for (let i = 0; i < value.length; i++) {
      const code = charCodeAt(value, i);
      if (code < 128) bytes++;
      else if (code < 2048) bytes += 2;
      else if (code >= 55296 && code <= 56319 && i + 1 < value.length &&
          charCodeAt(value, i + 1) >= 56320 && charCodeAt(value, i + 1) <= 57343) {
        bytes += 4;
        i++;
      } else bytes += 3;
    }
    return bytes;
  }

  function uploadName(value) {
    if (typeof value !== "string") throw storageError("FILE_INVALID_REQUEST", "上传文件名必须是字符串。");
    const name = normalizeString(value, "NFC");
    if (!trimString(name) || !wellFormedString(name) || utf8Length(name) > ${FILE_LIMITS.nameBytes}) {
      throw storageError("FILE_INVALID_REQUEST", "文件名须为有效文字，且不能超过 200 UTF-8 字节。");
    }
    for (let i = 0; i < name.length; i++) {
      const code = charCodeAt(name, i);
      if (code < 32 || code === 127 || code === 47 || code === 92 || code === 65533) {
        throw storageError("FILE_INVALID_REQUEST", "文件名不能包含路径分隔符、控制字符或无效文字。");
      }
    }
    return name;
  }

  const fileIdentifier = /^[A-Za-z0-9_-]{1,128}$/;
  const contentTypePattern = /^[a-z0-9!#$&^_.+-]+\\/[a-z0-9!#$&^_.+-]+$/i;

  async function fileCall(op, identifier, options) {
    const request = create(null);
    request.op = op;
    if (op === "get" || op === "getUpload" || op === "cancelUpload") {
      if (typeof identifier !== "string") throw storageError("FILE_INVALID_REQUEST", "文件或上传标识必须是字符串。");
      request[op === "get" ? "fileId" : "uploadId"] = identifier;
    } else {
      if (options === undefined && op === "list") options = create(null);
      if (!options || typeof options !== "object" || isArray(options)) {
        throw storageError("FILE_INVALID_REQUEST", "文件操作选项必须是对象。");
      }
      const prototype = getPrototype(options);
      if (prototype !== null && prototype !== objectPrototype) throw storageError("FILE_INVALID_REQUEST", "文件操作选项必须是普通对象。");
      const keys = ownKeys(options);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const allowed = op === "list"
          ? key === "prefix" || key === "cursor" || key === "limit"
          : key === "name" || key === "size" || key === "contentType" || key === "requestId";
        if (!allowed) throw storageError("FILE_INVALID_REQUEST", "文件操作不接受额外的参数、字节或作用域。");
        const entry = descriptor(options, key);
        if (!entry || !hasOwn(entry, "value") || !entry.enumerable) throw storageError("FILE_INVALID_REQUEST", "文件操作选项不能包含访问器或隐藏属性。");
        request[key] = entry.value;
      }
      if (op === "createUpload") {
        request.name = uploadName(request.name);
        if (!safeInteger(request.size) || request.size < 0) throw storageError("FILE_INVALID_REQUEST", "size 必须是非负安全整数字节数。");
        if (request.size > ${FILE_LIMITS.fileBytes}) throw storageError("FILE_TOO_LARGE", "单个文件不能超过 10 MiB。");
        if (typeof request.requestId !== "string" || !testPattern(fileIdentifier, request.requestId)) throw storageError("FILE_INVALID_REQUEST", "requestId 格式不正确。");
        if (request.contentType !== undefined && (typeof request.contentType !== "string" || request.contentType.length > 100 || !testPattern(contentTypePattern, request.contentType))) {
          throw storageError("FILE_INVALID_REQUEST", "contentType 必须是有效的 MIME 类型。");
        }
      } else {
        if (request.prefix !== undefined && (typeof request.prefix !== "string" || utf8Length(request.prefix) > ${FILE_LIMITS.nameBytes})) throw storageError("FILE_INVALID_REQUEST", "文件名前缀必须是最多 200 UTF-8 字节的字符串。");
        if (request.cursor !== undefined && request.cursor !== null && (typeof request.cursor !== "string" || !request.cursor || utf8Length(request.cursor) > ${FILE_LIMITS.cursorBytes})) throw storageError("FILE_INVALID_CURSOR", "文件分页游标格式不正确。");
        if (request.limit !== undefined && (!integer(request.limit) || request.limit < 1 || request.limit > 50)) throw storageError("FILE_INVALID_REQUEST", "文件分页数量必须是 1–50 的整数。");
      }
    }
    const json = stringify(request);
    if (utf8Length(json) > ${SANDBOX_LIMITS.storageRequestBytes}) throw storageError("FILE_REQUEST_TOO_LARGE", "文件操作请求不能超过 64 KiB。");
    if ((op === "get" || op === "getUpload" || op === "cancelUpload") && !testPattern(fileIdentifier, identifier)) throw storageError("FILE_INVALID_REQUEST", "文件或上传标识格式不正确。");
    const result = parse(await dispatchFiles(json));
    if (!result.ok) throw storageError(result.error.code, result.error.message);
    return result.value;
  }

  const files = freeze({
    get: (fileId) => fileCall("get", fileId),
    list: (options) => fileCall("list", undefined, options),
    createUpload: (options) => fileCall("createUpload", undefined, options),
    getUpload: (uploadId) => fileCall("getUpload", uploadId),
    cancelUpload: (uploadId) => fileCall("cancelUpload", uploadId)
  });

  async function invoke(handler, eventJson, contextJson) {
    const event = parse(eventJson);
    const context = parse(contextJson);
    context.log = log;
    context.storage = storage;
    context.files = files;
    freeze(context);
    const value = await handler(event, context);
    let json;
    try { json = stringify(value); }
    catch (_) { throw new NativeError("CLOUDFN_INVALID_RESULT: 返回值必须可序列化为 JSON。"); }
    if (typeof json !== "string") {
      throw new NativeError("CLOUDFN_INVALID_RESULT: 函数必须返回 JSON 值，不能返回 undefined、函数或 Symbol。");
    }
    if (json.length > ${SANDBOX_LIMITS.outputBytes}) {
      throw new NativeError("CLOUDFN_OUTPUT_TOO_LARGE: 返回值不能超过 64 KiB。");
    }
    return json;
  }
  return { invoke, describe };
}`;

interface Engine {
  runtime: QuickJSRuntime;
  context: QuickJSContext;
  keep: (handle: QuickJSHandle) => QuickJSHandle;
  runGuest: <T>(action: () => T) => T;
  unwrap: (result: { value?: QuickJSHandle; error?: QuickJSHandle }) => QuickJSHandle;
  settle: (handle: QuickJSHandle) => Promise<QuickJSHandle>;
  budgetError: () => SandboxFault | undefined;
  describeError: (handle: QuickJSHandle) => SandboxFault;
  dispose: () => void;
}

function createEngine(
  QuickJS: QuickJSWASMModule,
  mode: "execute" | "validate",
  timeoutMs: number,
  logs: SandboxLog[],
  onLogTruncated: () => void,
  capabilities?: SandboxCapabilities,
  wallTimeoutMs: number = SANDBOX_LIMITS.defaultWallTimeoutMs,
  startedAt = now(),
  control?: Pick<SandboxExecutionOptions, "signal" | "closeCapabilities">,
): Engine & { invoke?: QuickJSHandle } {
  const runtime = QuickJS.newRuntime();
  const deadlineAt = startedAt + wallTimeoutMs;
  // The instruction budget remains independent of wall time: Workers can freeze
  // Date.now() during guest CPU work. Awaiting storage never replenishes it.
  const interruptLimit = Math.max(64, Math.min(4000, Math.ceil(timeoutMs * 2)));
  let interrupts = 0;
  let interrupted = false;
  let cpuElapsedMs = 0;
  let guestStartedAt: number | undefined;
  let guestDepth = 0;
  let wallExpired = false;
  let jobs = 0;
  let logBytes = 0;
  let importRejected = false;
  let active = true;
  let cancelled = control?.signal?.aborted === true;
  let storageDispatch = capabilities?.storage;
  let filesDispatch = capabilities?.files;
  let capabilityCalls = 0;
  let nextRequestId = 0;
  let wake: (() => void) | undefined;
  const deferreds = new Map<number, QuickJSDeferredPromise>();
  const completions: { requestId: number; json: string }[] = [];
  const handles: QuickJSHandle[] = [];
  let context: QuickJSContext | undefined;
  let describe: QuickJSHandle | undefined;
  const wallTimer = setTimeout(() => { wallExpired = true; wake?.(); }, Math.max(0, deadlineAt - now()));
  const onAbort = () => {
    cancelled = true;
    storageDispatch = undefined; filesDispatch = undefined;
    try { control?.closeCapabilities?.(); } catch { /* VM cleanup must still run. */ }
    wake?.();
  };
  control?.signal?.addEventListener("abort", onAbort, { once: true });

  const budgetError = (): SandboxFault | undefined => {
    if (cancelled) return fail("EXECUTION_CANCELLED", "执行请求已取消。");
    if (wallExpired || now() >= deadlineAt) return fail("EXECUTION_TIMEOUT", "执行超过整体截止时间（含存储等待），已终止本次沙箱。");
    const cpuMs = cpuElapsedMs + (guestStartedAt === undefined ? 0 : Math.max(0, now() - guestStartedAt));
    if (interrupted || cpuMs >= timeoutMs) return fail("EXECUTION_LIMIT", "执行超过 CPU 时间或指令预算，已终止本次沙箱。");
    return undefined;
  };

  const runGuest = <T>(action: () => T): T => {
    if (guestDepth++ === 0) guestStartedAt = now();
    try { return action(); }
    finally {
      if (--guestDepth === 0) {
        cpuElapsedMs += Math.max(0, now() - guestStartedAt!);
        guestStartedAt = undefined;
      }
    }
  };

  const keep = (handle: QuickJSHandle) => { handles.push(handle); return handle; };

  const dispose = () => {
    // Close before freeing even one VM handle. Host completions below only use
    // this flag and a primitive queue; they can never enter a disposed runtime.
    active = false;
    storageDispatch = undefined;
    filesDispatch = undefined;
    control?.signal?.removeEventListener("abort", onAbort);
    clearTimeout(wallTimer);
    wake?.();
    wake = undefined;
    completions.length = 0;
    for (const deferred of deferreds.values()) deferred.dispose();
    deferreds.clear();
    for (let i = handles.length - 1; i >= 0; i--) if (handles[i].alive) handles[i].dispose();
    if (context?.alive) context.dispose();
    if (runtime.alive) runtime.dispose();
  };

  const describeError = (handle: QuickJSHandle): SandboxFault => {
    const budget = budgetError();
    if (budget) return budget;
    if (importRejected) return fail("IMPORTS_DISABLED", "首版暂不支持 import、npm 依赖或外部模块。");
    let message = "函数执行失败，或达到沙箱资源限制。";
    let code: unknown;
    if (context && describe) {
      const vm = context;
      const result = runGuest(() => vm.callFunction(describe!, vm.undefined, handle));
      if (!("value" in result)) {
        result.error.dispose();
        return budgetError() ?? fail("RESOURCE_LIMIT", message);
      }
      try {
        if (vm.typeof(result.value) === "string") {
          const description = JSON.parse(vm.getString(result.value)) as { message?: unknown; code?: unknown };
          if (typeof description.message === "string") message = limitText(description.message, 2048);
          code = description.code;
        }
      } catch { /* Description is generated in the guest under its CPU budget. */ }
      finally { result.value.dispose(); }
    } else if (context) {
      // Before user code is evaluated, error fields can only be engine-created.
      const value = context.getProp(handle, "message");
      try { if (context.typeof(value) === "string") message = limitText(context.getString(value), 2048); }
      finally { value.dispose(); }
    }
    const exceeded = budgetError();
    if (exceeded) return exceeded;
    if (isStorageCode(code) || isFileCode(code)) return fail(code, message);
    if (/out of memory|allocation failed|memory limit/i.test(message)) return fail("MEMORY_LIMIT", "函数超过 24 MiB 沙箱内存限制。");
    if (/stack overflow/i.test(message)) return fail("STACK_LIMIT", "函数超过沙箱调用栈限制。");
    if (message.includes("CLOUDFN_INVALID_RESULT")) return fail("INVALID_RESULT", message.replace(/^.*CLOUDFN_INVALID_RESULT:\s*/, ""));
    if (message.includes("CLOUDFN_OUTPUT_TOO_LARGE")) return fail("OUTPUT_TOO_LARGE", "返回值不能超过 64 KiB。");
    return fail("EXECUTION_ERROR", message);
  };

  const unwrap = (result: { value?: QuickJSHandle; error?: QuickJSHandle }): QuickJSHandle => {
    if (result.error) {
      try { throw describeError(result.error); }
      finally { result.error.dispose(); }
    }
    if (!result.value) throw fail("RUNTIME_ERROR", "沙箱没有返回有效的运行结果。");
    return keep(result.value);
  };

  const enqueue = (requestId: number, json: string) => {
    if (!active || cancelled) return;
    completions.push({ requestId, json });
    wake?.();
  };

  const settle = async (handle: QuickJSHandle): Promise<QuickJSHandle> => {
    if (!context) throw fail("RUNTIME_ERROR", "沙箱尚未初始化。");
    const vm = context;
    while (active) {
      const budget = budgetError();
      if (budget) throw budget;
      // A completed handler wins over detached storage callbacks and microtasks.
      // Fire-and-forget work does not extend the lifetime of an invocation.
      const state = vm.getPromiseState(handle);
      if (state.type === "fulfilled") return state.notAPromise ? keep(handle.dup()) : keep(state.value);
      if (state.type === "rejected") {
        try { throw describeError(state.error); }
        finally { state.error.dispose(); }
      }
      while (completions.length) {
        const completion = completions.shift()!;
        const deferred = deferreds.get(completion.requestId);
        if (!deferred) continue;
        const response = vm.newString(completion.json);
        try { runGuest(() => deferred.resolve(response)); }
        finally {
          response.dispose();
          deferred.dispose();
          deferreds.delete(completion.requestId);
        }
      }
      if (runtime.hasPendingJob()) {
        if (++jobs > SANDBOX_LIMITS.pendingJobs) throw fail("EXECUTION_LIMIT", "Promise 任务超过执行预算，已终止本次沙箱。");
        const result = runGuest(() => runtime.executePendingJobs(1));
        if (result.error) {
          try { throw describeError(result.error); }
          finally { result.error.dispose(); }
        }
        // A bounded batch yields to host I/O and timers, including our deadline.
        if (jobs % 32 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
        continue;
      }
      if (!deferreds.size) throw fail("UNRESOLVED_PROMISE", "函数等待了无法完成的 Promise。仅提供受控存储异步操作，不提供计时器或外部网络 I/O。");
      // No synchronous polling: the next completion or wall deadline wakes us.
      await new Promise<void>(resolve => { wake = resolve; });
      wake = undefined;
    }
    throw fail("STORAGE_CLOSED", "本次执行已结束。");
  };

  try {
    runtime.setMemoryLimit(SANDBOX_LIMITS.memoryBytes);
    runtime.setMaxStackSize(SANDBOX_LIMITS.stackBytes);
    runtime.setInterruptHandler(() => {
      interrupted ||= ++interrupts > interruptLimit;
      return !!budgetError();
    });
    runtime.setModuleLoader(() => {
      importRejected = true;
      return { error: new Error("IMPORTS_DISABLED") };
    });
    context = runtime.newContext();
    const vm = context;
    // Validation runs only a trusted throw before any user statement. Keep its
    // VM free of runtime closures and host callbacks; all limits still apply.
    if (mode === "validate") return { runtime, context: vm, keep, runGuest, unwrap, settle, budgetError, describeError, dispose };
    const emitLog = keep(vm.newFunction("emitLog", (levelHandle, messageHandle) => {
      if (!levelHandle || !messageHandle || vm.typeof(levelHandle) !== "string" || vm.typeof(messageHandle) !== "string") return vm.undefined;
      if (logs.length >= SANDBOX_LIMITS.logEntries || logBytes >= SANDBOX_LIMITS.logBytes) {
        onLogTruncated();
        return vm.undefined;
      }
      const level = vm.getString(levelHandle) as SandboxLogLevel;
      if (!["debug", "info", "warn", "error"].includes(level)) return vm.undefined;
      const raw = vm.getString(messageHandle);
      const remaining = SANDBOX_LIMITS.logBytes - logBytes;
      const message = limitText(raw, Math.min(SANDBOX_LIMITS.logLineBytes, remaining));
      const byteLength = encoder.encode(message).byteLength;
      if (byteLength > remaining) { onLogTruncated(); return vm.undefined; }
      if (message !== raw) onLogTruncated();
      logs.push({ level, message, timestamp: new Date(now()).toISOString() });
      logBytes += byteLength;
      return vm.undefined;
    }));
    const createDispatch = (kind: "storage" | "files") => keep(vm.newFunction(`dispatch_${kind}`, (requestHandle) => {
      const isFile = kind === "files";
      const prefix = isFile ? "FILE" : "STORAGE";
      const errorJson = isFile ? fileErrorJson : storageErrorJson;
      const rejected = (code: string) => vm.newString(errorJson(fail(code, "")));
      if (!active || cancelled) return rejected(`${prefix}_CLOSED`);
      // The call count and deferred registry are shared by both capabilities.
      if (++capabilityCalls > SANDBOX_LIMITS.storageCalls) return rejected(`${prefix}_OPERATION_LIMIT`);
      if (isFile ? !filesDispatch : !storageDispatch) return rejected(isFile ? "FILE_STORAGE_UNAVAILABLE" : "STORAGE_UNAVAILABLE");
      if (deferreds.size >= SANDBOX_LIMITS.storageInflight) return rejected(`${prefix}_CONCURRENCY_LIMIT`);
      if (!requestHandle || vm.typeof(requestHandle) !== "string") return rejected(`${prefix}_INVALID_REQUEST`);
      let request: StorageRequest | FileRequest;
      try { request = isFile ? parseFileRequestJson(vm.getString(requestHandle)) : parseStorageRequestJson(vm.getString(requestHandle)); }
      catch (error) { return vm.newString(errorJson(error)); }
      const requestId = ++nextRequestId;
      const deferred = vm.newPromise();
      deferreds.set(requestId, deferred);
      const returned = deferred.handle.dup();
      const rejectedCompletion = (error: unknown) => {
        if (active) enqueue(requestId, errorJson(error));
      };
      try {
        // Submit while live. A completion only queues primitive JSON and cannot
        // enter the VM after dispose or start a detached follow-up operation.
        const pending = isFile ? filesDispatch!(request as FileRequest) : storageDispatch!(request as StorageRequest);
        void Promise.resolve(pending).then(value => {
          if (!active) return;
          try { enqueue(requestId, isFile ? serializeFileResponse(value) : serializeStorageResponse(value)); }
          catch (error) { rejectedCompletion(error); }
        }, rejectedCompletion);
      } catch (error) { rejectedCompletion(error); }
      return returned;
    }));
    const dispatchStorage = createDispatch("storage");
    const dispatchFiles = createDispatch("files");
    const factory = unwrap(runGuest(() => vm.evalCode(BOOTSTRAP, "cloudfn-bootstrap.js", { type: "global" })));
    const helpers = unwrap(runGuest(() => vm.callFunction(factory, vm.undefined, emitLog, dispatchStorage, dispatchFiles)));
    describe = keep(vm.getProp(helpers, "describe"));
    const invoke = keep(vm.getProp(helpers, "invoke"));
    return { runtime, context: vm, keep, runGuest, unwrap, settle, budgetError, describeError, dispose, invoke };
  } catch (error) {
    dispose();
    throw error;
  }
}

function errorValue(error: unknown): SandboxError {
  if (error instanceof SandboxFault) return { code: error.code, message: error.message };
  // Do not expose implementation paths, WASM addresses or host stack traces.
  return { code: "RUNTIME_ERROR", message: "沙箱运行失败，请稍后重试或简化函数。" };
}

/**
 * Verify module syntax without executing any user statement. quickjs-emscripten
 * 0.32.0 mishandles module compileOnly in QTS_Eval. Normal module evaluation is
 * safe here because imports are rejected first and a trusted throw is inserted
 * before all user statements. Only that exact primitive exception is accepted.
 */
export function validateSandboxCode(QuickJS: QuickJSWASMModule, code: string, options?: SandboxExecutionOptions): SandboxValidation {
  const timing = createMetrics(options);
  const { metrics } = timing;
  let engine: ReturnType<typeof createEngine> | undefined;
  let moduleStarted: number | undefined;
  try {
    const deadlineAt = absoluteDeadline(options, now() + SANDBOX_LIMITS.defaultWallTimeoutMs);
    const validationStarted = timing.read();
    metrics.validationCacheHit = false;
    try { metrics.validationCacheHit = sourceValidationCache.validate(code, SOURCE_VALIDATION_POLICY_VERSION, options?.cachePartition); }
    finally { metrics.staticValidationMs = timing.elapsed(validationStarted); }
    const initStarted = timing.read();
    const engineStartedAt = now();
    absoluteDeadline(options, deadlineAt);
    try { engine = createEngine(QuickJS, "validate", SANDBOX_LIMITS.defaultTimeoutMs, [], () => {}, undefined, deadlineAt - engineStartedAt, engineStartedAt, options); }
    finally { metrics.sandboxInitMs = timing.elapsed(initStarted); }
    const initialBudget = engine.budgetError();
    if (initialBudget) throw initialBudget;
    const { context: vm, runtime, keep, runGuest } = engine;
    const sentinel = "cloudfn-validation-" + crypto.randomUUID();
    // A hashbang is allowed only on the original first line. Preserve it as a
    // same-length comment when adding the trusted first statement.
    const source = "throw " + JSON.stringify(sentinel) + ";\n" + (code.startsWith("#!") ? "//" + code.slice(2) : code);
    const accept = (error: QuickJSHandle): SandboxValidation => {
      if (vm.typeof(error) !== "string" || vm.getString(error) !== sentinel) throw engine!.describeError(error);
      const budget = engine!.budgetError();
      if (budget) throw budget;
      return { valid: true, executionState: "not_started", metrics };
    };
    moduleStarted = timing.read();
    const evaluated = runGuest(() => vm.evalCode(source, "function.mjs", { type: "module" }));
    if (evaluated.error) {
      try { return accept(evaluated.error); }
      finally { evaluated.error.dispose(); }
    }
    const pending = keep(evaluated.value);
    let jobs = 0;
    for (;;) {
      const budget = engine.budgetError();
      if (budget) throw budget;
      const state = runGuest(() => vm.getPromiseState(pending));
      if (state.type === "rejected") {
        try { return accept(state.error); }
        finally { state.error.dispose(); }
      }
      if (state.type === "fulfilled") {
        if (!state.notAPromise) state.value.dispose();
        throw fail("RUNTIME_ERROR", "代码验证没有到达安全终止点。");
      }
      // Top-level await makes the module asynchronous even though its trusted
      // first statement throws. Drain only a bounded number of engine jobs.
      if (!runtime.hasPendingJob()) throw fail("RUNTIME_ERROR", "代码验证无法安全完成。");
      if (++jobs > SANDBOX_LIMITS.pendingJobs) throw fail("EXECUTION_LIMIT", "代码验证超过 Promise 任务预算。");
      const executed = runGuest(() => runtime.executePendingJobs(1));
      if (executed.error) {
        try { return accept(executed.error); }
        finally { executed.error.dispose(); }
      }
    }
  } catch (error) {
    const formatted = errorValue(error);
    return { valid: false, executionState: "not_started", error: { ...formatted, code: formatted.code === "EXECUTION_ERROR" ? "SYNTAX_ERROR" : formatted.code }, metrics };
  } finally {
    if (moduleStarted !== undefined) metrics.moduleEvalMs = timing.elapsed(moduleStarted);
    const cleanupStarted = timing.read();
    try { engine?.dispose(); }
    finally {
      metrics.cleanupMs = engine ? timing.elapsed(cleanupStarted) : 0;
      metrics.vmTotalMs = timing.elapsed(timing.started);
    }
  }
}

/**
 * Guest CPU and total elapsed time are independently bounded. All VM handles
 * are disposed before this Promise resolves, including pending storage promises.
 * The wrapper must also enforce HTTP body limits and an overall hosting quota.
 */
export async function executeSandbox(QuickJS: QuickJSWASMModule, input: SandboxInput, capabilities?: SandboxCapabilities, options?: SandboxExecutionOptions): Promise<SandboxResult> {
  const startedAt = now();
  const timing = createMetrics(options);
  const { metrics } = timing;
  const logs: SandboxLog[] = [];
  let logsTruncated = false;
  let executionState: SandboxExecutionState = "not_started";
  let engine: ReturnType<typeof createEngine> | undefined;
  const finish = (value: Omit<SandboxResult, "durationMs" | "logs" | "logsTruncated" | "metrics">): SandboxResult => ({
    ...value, executionState, durationMs: Math.max(0, now() - startedAt), logs, logsTruncated, metrics,
  });
  try {
    // Check before parsing or creating a VM, including after a slow engine start.
    absoluteDeadline(options, startedAt + SANDBOX_LIMITS.defaultWallTimeoutMs);
    const validationStarted = timing.read();
    metrics.validationCacheHit = false;
    try { metrics.validationCacheHit = sourceValidationCache.validate(input.code, SOURCE_VALIDATION_POLICY_VERSION, options?.cachePartition); }
    finally { metrics.staticValidationMs = timing.elapsed(validationStarted); }
    let eventJson: string | undefined;
    try { eventJson = JSON.stringify(input.event); }
    catch { throw fail("INVALID_INPUT", "输入必须是可序列化的 JSON。"); }
    if (eventJson === undefined) throw fail("INVALID_INPUT", "输入必须是 JSON 值。");
    if (encoder.encode(eventJson).byteLength > SANDBOX_LIMITS.inputBytes) throw fail("INPUT_TOO_LARGE", "输入不能超过 64 KiB。");
    const timeoutMs = Number.isFinite(input.timeoutMs)
      ? Math.max(25, Math.min(SANDBOX_LIMITS.maxTimeoutMs, input.timeoutMs!))
      : SANDBOX_LIMITS.defaultTimeoutMs;
    const requestedWallTimeoutMs = Number.isFinite(input.wallTimeoutMs)
      ? Math.max(25, Math.min(SANDBOX_LIMITS.maxWallTimeoutMs, input.wallTimeoutMs!))
      : SANDBOX_LIMITS.defaultWallTimeoutMs;
    const deadlineAt = absoluteDeadline(options, startedAt + requestedWallTimeoutMs);
    const wallTimeoutMs = deadlineAt - startedAt;
    const initStarted = timing.read();
    try { engine = createEngine(QuickJS, "execute", timeoutMs, logs, () => { logsTruncated = true; }, capabilities, wallTimeoutMs, startedAt, options); }
    finally { metrics.sandboxInitMs = timing.elapsed(initStarted); }
    const initialBudget = engine.budgetError();
    if (initialBudget) throw initialBudget;
    const { context: vm, keep, runGuest, unwrap, settle } = engine;
    const invoke = engine.invoke;
    if (!invoke) throw fail("RUNTIME_ERROR", "沙箱没有初始化函数执行入口。");
    const moduleStarted = timing.read();
    let exports: QuickJSHandle;
    executionState = "started";
    try { exports = await settle(unwrap(runGuest(() => vm.evalCode(input.code, "function.mjs", { type: "module" })))); }
    finally { metrics.moduleEvalMs = timing.elapsed(moduleStarted); }
    const handler = keep(vm.getProp(exports, "handler"));
    if (vm.typeof(handler) !== "function") throw fail("HANDLER_MISSING", "请导出 handler 函数：export function handler(event, context) { ... }");
    const event = keep(vm.newString(eventJson));
    const contextJson = keep(vm.newString(JSON.stringify({
      invocationId: input.invocationId,
      requestId: input.invocationId,
      functionName: input.functionName,
      version: input.version,
      versionId: input.version,
      environment: input.environment === "production" ? "production" : "test",
      deadlineAt: startedAt + wallTimeoutMs,
    })));
    const handlerStarted = timing.read();
    let completed: QuickJSHandle;
    try { completed = await settle(unwrap(runGuest(() => vm.callFunction(invoke, vm.undefined, handler, event, contextJson)))); }
    finally { metrics.handlerMs = timing.elapsed(handlerStarted); }
    const budget = engine.budgetError();
    if (budget) throw budget;
    if (vm.typeof(completed) !== "string") throw fail("INVALID_RESULT", "函数必须返回 JSON 值。");
    const outputJson = vm.getString(completed);
    if (encoder.encode(outputJson).byteLength > SANDBOX_LIMITS.outputBytes) throw fail("OUTPUT_TOO_LARGE", "返回值不能超过 64 KiB。");
    const output = JSON.parse(outputJson) as JsonValue;
    executionState = "completed";
    return finish({ success: true, output });
  } catch (error) {
    if (executionState === "started") executionState = "unknown";
    return finish({ success: false, error: errorValue(error) });
  } finally {
    const cleanupStarted = timing.read();
    try { engine?.dispose(); }
    finally {
      metrics.cleanupMs = engine ? timing.elapsed(cleanupStarted) : 0;
      metrics.vmTotalMs = timing.elapsed(timing.started);
    }
  }
}
