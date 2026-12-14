import type { SqlDatabase, SqlValue } from "./database";
import type { JsonValue } from "./sandbox-types";
import type { StorageDispatch, StorageRequest, StorageScope } from "./storage-types";

import { STORAGE_LIMITS, StorageError } from "@cloudfn/contracts/storage";
export { STORAGE_LIMITS, StorageError } from "@cloudfn/contracts/storage";

interface DataRow {
  key: string | null;
  valueJson: string | null;
  revision: string | null;
  bytes: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}
interface MutationRow { key: string; revision: string; bytes: number; updatedAt: string }
interface Metadata { key: string; revision: string; bytes: number; createdAt: string; updatedAt: string }

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const METADATA_COLUMNS = "d.key AS key, d.revision AS revision, d.bytes AS bytes, d.created_at AS createdAt, d.updated_at AS updatedAt";
const DATA_COLUMNS = `${METADATA_COLUMNS}, d.value_json AS valueJson`;
const NAMESPACE_SQL = "SELECT id FROM functions WHERE id = ? AND owner_id = ?";
const SET_SQL = `INSERT INTO function_data (owner_id, function_id, environment, key, value_json, revision, bytes, created_at, updated_at)
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM functions WHERE id = ? AND owner_id = ?)
  ON CONFLICT(owner_id, function_id, environment, key) DO UPDATE SET
    value_json = excluded.value_json, revision = excluded.revision, bytes = excluded.bytes, updated_at = excluded.updated_at
  RETURNING key, revision, bytes, updated_at AS updatedAt`;
const CREATE_SQL = `INSERT INTO function_data (owner_id, function_id, environment, key, value_json, revision, bytes, created_at, updated_at)
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM functions WHERE id = ? AND owner_id = ?)
  AND NOT EXISTS (SELECT 1 FROM function_data WHERE owner_id = ? AND function_id = ? AND environment = ? AND key = ?)
  ON CONFLICT(owner_id, function_id, environment, key) DO NOTHING
  RETURNING key, revision, bytes, updated_at AS updatedAt`;
const UPDATE_SQL = `UPDATE function_data SET value_json = ?, revision = ?, bytes = ?, updated_at = ?
  WHERE owner_id = ? AND function_id = ? AND environment = ? AND key = ? AND revision = ?
  AND EXISTS (SELECT 1 FROM functions WHERE id = ? AND owner_id = ?)
  RETURNING key, revision, bytes, updated_at AS updatedAt`;
const DELETE_SQL = `DELETE FROM function_data
  WHERE owner_id = ? AND function_id = ? AND environment = ? AND key = ?
  AND (? IS NULL OR revision = ?) AND EXISTS (SELECT 1 FROM functions WHERE id = ? AND owner_id = ?)
  RETURNING key`;
const GET_SQL = `SELECT ${DATA_COLUMNS} FROM functions f LEFT JOIN function_data d
  ON d.function_id = f.id AND d.owner_id = f.owner_id AND d.environment = ? AND d.key = ?
  WHERE f.id = ? AND f.owner_id = ?`;
const LIST_SQL = `SELECT ${METADATA_COLUMNS} FROM functions f LEFT JOIN function_data d
  ON d.function_id = f.id AND d.owner_id = f.owner_id AND d.environment = ?
  AND substr(d.key, 1, length(?)) = ? COLLATE BINARY AND (? IS NULL OR d.key > ? COLLATE BINARY)
  WHERE f.id = ? AND f.owner_id = ? ORDER BY d.key COLLATE BINARY LIMIT ?`;
const STATS_SQL = `SELECT COUNT(d.key) AS count, COALESCE(SUM(d.bytes), 0) AS totalBytes
  FROM functions f LEFT JOIN function_data d
  ON d.function_id = f.id AND d.owner_id = f.owner_id AND d.environment = ?
  WHERE f.id = ? AND f.owner_id = ? GROUP BY f.id`;
const EXPORT_SQL = `SELECT ${DATA_COLUMNS} FROM functions f LEFT JOIN function_data d
  ON d.function_id = f.id AND d.owner_id = f.owner_id AND d.environment = ?
  WHERE f.id = ? AND f.owner_id = ? ORDER BY d.key COLLATE BINARY LIMIT ?`;

function namespaceError(): StorageError {
  return new StorageError(404, "STORAGE_NAMESPACE_NOT_FOUND", "函数不存在或无权访问这个数据空间。");
}
function conflictError(): StorageError {
  return new StorageError(409, "STORAGE_CONFLICT", "数据已被其他操作修改或删除，请重新读取后重试。");
}
function unavailableError(): StorageError {
  return new StorageError(503, "STORAGE_UNAVAILABLE", "数据服务暂时不可用，请稍后重试。");
}
function normalizeError(error: unknown): StorageError {
  if (error instanceof StorageError) return error;
  const message = error instanceof Error ? error.message : "";
  if (message.includes("STORAGE_QUOTA_EXCEEDED")) {
    return new StorageError(413, "STORAGE_QUOTA_EXCEEDED", "账户数据已达到 2,000 个键或 10 MiB 的上限，请删除部分数据后重试。");
  }
  if (message.includes("STORAGE_NAMESPACE_NOT_FOUND")) return namespaceError();
  return unavailableError();
}
function wellFormed(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}
function validScopePart(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1_024 && !value.includes("\0") && wellFormed(value) && encoder.encode(value).length <= 1_024;
}
function validateKey(value: unknown, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && !value.length) || value.length > STORAGE_LIMITS.keyBytes || value.includes("\0") || !wellFormed(value) || encoder.encode(value).length > STORAGE_LIMITS.keyBytes) {
    throw new StorageError(400, "STORAGE_INVALID_KEY", "键与前缀须为有效的 Unicode 字符串，最多 256 UTF-8 字节；键不能为空，且不能包含空字符。");
  }
  return value;
}
function validateRevision(value: unknown, createAllowed: boolean): string | null | undefined {
  if (value === undefined || (createAllowed && value === null)) return value;
  if (typeof value !== "string" || !value.length || value.length > 128 || value.includes("\0") || !wellFormed(value)) {
    throw new StorageError(400, "STORAGE_INVALID_REVISION", "修订标识无效；仅创建操作可以使用 ifRevision: null。");
  }
  return value;
}
function validateRequest(request: StorageRequest): Record<string, unknown> {
  if (!request || typeof request !== "object" || Array.isArray(request)) throw new StorageError(400, "STORAGE_INVALID_REQUEST", "数据操作必须是 JSON 对象。");
  const prototype = Object.getPrototypeOf(request);
  if ((prototype !== Object.prototype && prototype !== null) || Object.getOwnPropertySymbols(request).length) throw new StorageError(400, "STORAGE_INVALID_REQUEST", "数据操作必须是 JSON 对象。");
  const descriptors = Object.getOwnPropertyDescriptors(request);
  if (Object.values(descriptors).some(d => !d.enumerable || !Object.hasOwn(d, "value"))) throw new StorageError(400, "STORAGE_INVALID_REQUEST", "数据操作包含无效字段。");
  const operation = descriptors.op?.value;
  const allowed = operation === "get" ? ["op", "key"] : operation === "set" ? ["op", "key", "value", "ifRevision"] : operation === "delete" ? ["op", "key", "ifRevision"] : operation === "list" ? ["op", "prefix", "cursor", "limit"] : null;
  if (!allowed || Object.keys(descriptors).some(key => !allowed.includes(key))) throw new StorageError(400, "STORAGE_INVALID_REQUEST", "数据操作或参数无效。");
  return request as unknown as Record<string, unknown>;
}

/** Validate before serialization: JSON.stringify alone silently discards unsupported values. */
function encodeValue(value: unknown): { json: string; bytes: number } {
  let bytes = 0;
  let nodes = 0;
  const ancestors = new Set<object>();
  const invalid = () => new StorageError(400, "STORAGE_INVALID_VALUE", "值必须是有限、无循环引用的有效 JSON，且嵌套不能超过 64 层。");
  const oversized = () => new StorageError(413, "STORAGE_VALUE_TOO_LARGE", "JSON 值不能超过 32 KiB（UTF-8 编码）。");
  function add(count: number) {
    bytes += count;
    if (bytes > STORAGE_LIMITS.valueBytes) throw oversized();
  }
  function stringBytes(input: string) {
    if (input.length > STORAGE_LIMITS.valueBytes) throw oversized();
    if (!wellFormed(input)) throw invalid();
    add(encoder.encode(JSON.stringify(input)).length);
  }
  function visit(input: unknown, depth: number): void {
    if (depth > STORAGE_LIMITS.jsonDepth) throw invalid();
    if (++nodes > STORAGE_LIMITS.jsonNodes) throw oversized();
    if (input === null) { add(4); return; }
    if (typeof input === "string") { stringBytes(input); return; }
    if (typeof input === "boolean") { add(input ? 4 : 5); return; }
    if (typeof input === "number") {
      if (!Number.isFinite(input)) throw invalid();
      add(JSON.stringify(input).length);
      return;
    }
    if (typeof input !== "object" || ancestors.has(input)) throw invalid();
    if (Object.getOwnPropertySymbols(input).length) throw invalid();
    const array = Array.isArray(input);
    const prototype = Object.getPrototypeOf(input);
    if (!array && prototype !== Object.prototype && prototype !== null) throw invalid();
    if (array && prototype !== Array.prototype) throw invalid();
    ancestors.add(input);
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const keys = Object.keys(descriptors);
    add(2);
    if (array) {
      if (input.length > STORAGE_LIMITS.jsonNodes || keys.length !== input.length + 1) throw invalid();
      if (input.length) add(input.length - 1);
      for (let i = 0; i < input.length; i++) {
        const descriptor = descriptors[String(i)];
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) throw invalid();
        visit(descriptor.value, depth + 1);
      }
    } else {
      if (keys.length) add(keys.length - 1);
      for (const key of keys) {
        const descriptor = descriptors[key];
        if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) throw invalid();
        stringBytes(key);
        add(1);
        visit(descriptor.value, depth + 1);
      }
    }
    ancestors.delete(input);
  }
  try {
    visit(value, 0);
    const json = JSON.stringify(value);
    if (json === undefined || encoder.encode(json).length !== bytes) throw invalid();
    return { json, bytes };
  } catch (error) {
    if (error instanceof StorageError) throw error;
    throw invalid();
  }
}

function metadata(row: DataRow): Metadata {
  if (row.key === null || row.revision === null || row.bytes === null || row.createdAt === null || row.updatedAt === null) throw unavailableError();
  return { key: row.key, revision: row.revision, bytes: row.bytes, createdAt: row.createdAt, updatedAt: row.updatedAt };
}
function record(row: DataRow): JsonValue {
  if (row.valueJson === null) throw unavailableError();
  return { ...metadata(row), value: JSON.parse(row.valueJson) as JsonValue };
}
function encodeCursor(binding: string, prefix: string, key: string): string {
  const bytes = encoder.encode(JSON.stringify([1, binding, prefix, key]));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function decodeCursor(value: unknown, binding: string, prefix: string): string | null {
  if (value === undefined || value === null) return null;
  try {
    if (typeof value !== "string" || !value.length || value.length > STORAGE_LIMITS.cursorBytes || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    const decoded: unknown = JSON.parse(decoder.decode(Uint8Array.from(binary, character => character.charCodeAt(0))));
    if (!Array.isArray(decoded) || decoded.length !== 4 || decoded[0] !== 1 || decoded[1] !== binding || decoded[2] !== prefix) throw new Error();
    const key = validateKey(decoded[3]);
    if (!key.startsWith(prefix) || encodeCursor(binding, prefix, key) !== value) throw new Error();
    return key;
  } catch {
    throw new StorageError(400, "STORAGE_INVALID_CURSOR", "分页标识无效，或与当前函数、环境、前缀不匹配。");
  }
}

export function createStorageService(database: SqlDatabase, suppliedScope: StorageScope): {
  dispatch: StorageDispatch;
  stats(): Promise<{ count: number; totalBytes: number }>;
  exportData(): Promise<JsonValue>;
  close(): void;
} {
  if (!suppliedScope || !validScopePart(suppliedScope.ownerId) || !validScopePart(suppliedScope.functionId) || !["test", "production"].includes(suppliedScope.environment)) throw namespaceError();
  const scope = Object.freeze({ ownerId: suppliedScope.ownerId, functionId: suppliedScope.functionId, environment: suppliedScope.environment });
  const namespaceParams: SqlValue[] = [scope.functionId, scope.ownerId];
  let active = true;
  let operations = 0;
  let bindingPromise: Promise<string> | undefined;
  function assertActive() {
    if (!active) throw new StorageError(409, "STORAGE_CLOSED", "本次执行已结束，不能继续访问数据。");
  }
  async function first<T>(sql: string, params: SqlValue[]): Promise<T | null> {
    assertActive();
    try {
      const result = await database.first<T>(sql, params);
      assertActive();
      return result;
    } catch (error) { assertActive(); throw normalizeError(error); }
  }
  async function all<T>(sql: string, params: SqlValue[]): Promise<T[]> {
    assertActive();
    try {
      const result = await database.all<T>(sql, params);
      assertActive();
      return result;
    } catch (error) { assertActive(); throw normalizeError(error); }
  }
  async function assertNamespace() {
    const row = await first(NAMESPACE_SQL, namespaceParams);
    assertActive();
    if (!row) throw namespaceError();
  }
  async function cursorBinding(): Promise<string> {
    assertActive();
    bindingPromise ??= crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([scope.ownerId, scope.functionId, scope.environment])))
      .then(buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, "0")).join(""));
    const binding = await bindingPromise;
    assertActive();
    return binding;
  }
  async function execute(request: Record<string, unknown>): Promise<JsonValue> {
    if (request.op === "get") {
      const key = validateKey(request.key);
      const row = await first<DataRow>(GET_SQL, [scope.environment, key, ...namespaceParams]);
      assertActive();
      if (!row) throw namespaceError();
      return row.key === null ? null : record(row);
    }
    if (request.op === "set") {
      const key = validateKey(request.key);
      const ifRevision = validateRevision(request.ifRevision, true);
      const { json, bytes } = encodeValue(request.value);
      const revision = crypto.randomUUID();
      const now = new Date().toISOString();
      let result: MutationRow | null;
      if (typeof ifRevision === "string") {
        result = await first<MutationRow>(UPDATE_SQL, [json, revision, bytes, now, scope.ownerId, scope.functionId, scope.environment, key, ifRevision, ...namespaceParams]);
      } else {
        const params: SqlValue[] = [scope.ownerId, scope.functionId, scope.environment, key, json, revision, bytes, now, now, ...namespaceParams];
        if (ifRevision === null) params.push(scope.ownerId, scope.functionId, scope.environment, key);
        result = await first<MutationRow>(ifRevision === null ? CREATE_SQL : SET_SQL, params);
      }
      assertActive();
      if (result) return { ...result };
      await assertNamespace();
      assertActive();
      throw conflictError();
    }
    if (request.op === "delete") {
      const key = validateKey(request.key);
      const ifRevision = validateRevision(request.ifRevision, false);
      const result = await first<{ key: string }>(DELETE_SQL, [scope.ownerId, scope.functionId, scope.environment, key, ifRevision ?? null, ifRevision ?? null, ...namespaceParams]);
      assertActive();
      if (result) return true;
      await assertNamespace();
      assertActive();
      if (ifRevision !== undefined) throw conflictError();
      return false;
    }
    const prefix = validateKey(request.prefix === undefined ? "" : request.prefix, true);
    const limit = request.limit === undefined ? STORAGE_LIMITS.listLimit : request.limit;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > STORAGE_LIMITS.listLimit) throw new StorageError(400, "STORAGE_INVALID_REQUEST", "每页数量必须是 1 至 50 的整数。");
    const binding = await cursorBinding();
    assertActive();
    const lastKey = decodeCursor(request.cursor, binding, prefix);
    const rows = await all<DataRow>(LIST_SQL, [scope.environment, prefix, prefix, lastKey, lastKey, ...namespaceParams, limit + 1]);
    assertActive();
    if (!rows.length) throw namespaceError();
    const present = rows.filter(row => row.key !== null);
    const items = present.slice(0, limit).map(row => ({ ...metadata(row) }));
    return { items, nextCursor: present.length > limit ? encodeCursor(binding, prefix, items[items.length - 1].key) : null };
  }
  const dispatch: StorageDispatch = async request => {
    assertActive();
    if (++operations > STORAGE_LIMITS.operationsPerInvocation) throw new StorageError(429, "STORAGE_OPERATION_LIMIT", "每次执行最多进行 20 次数据操作。");
    try {
      const result = await execute(validateRequest(request));
      assertActive();
      return result;
    } catch (error) { assertActive(); throw normalizeError(error); }
  };
  return {
    dispatch,
    async stats() {
      const result = await first<{ count: number; totalBytes: number }>(STATS_SQL, [scope.environment, ...namespaceParams]);
      assertActive();
      if (!result) throw namespaceError();
      return { count: result.count, totalBytes: result.totalBytes };
    },
    async exportData() {
      try {
        const rows = await all<DataRow>(EXPORT_SQL, [scope.environment, ...namespaceParams, STORAGE_LIMITS.accountKeys + 1]);
        assertActive();
        if (!rows.length) throw namespaceError();
        const present = rows.filter(row => row.key !== null);
        const totalBytes = present.reduce((sum, row) => sum + (row.bytes ?? 0), 0);
        if (present.length > STORAGE_LIMITS.accountKeys || totalBytes > STORAGE_LIMITS.accountBytes) throw unavailableError();
        return { format: "cloudfn-data-export-v1", functionId: scope.functionId, environment: scope.environment, exportedAt: new Date().toISOString(), count: present.length, totalBytes, items: present.map(record) };
      } catch (error) { assertActive(); throw normalizeError(error); }
    },
    close() { active = false; },
  };
}
