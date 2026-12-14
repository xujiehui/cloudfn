import type { SqlDatabase, SqlValue } from "./database";
import type { JsonValue } from "./sandbox-types";
import type { FileObjectStore } from "./file-store";
import { FILE_LIMITS, FileError, type FileDispatch, type FileMetadata, type FileRequest, type FileScope, type FileStats, type FileStatus, type UploadStatus } from "./file-types";

const encoder = new TextEncoder();
const nowIso = () => new Date().toISOString();
const later = (milliseconds: number) => new Date(Date.now() + milliseconds).toISOString();
const uuid = () => crypto.randomUUID();
export interface FileRow {
  id: string; ownerId: string; functionId: string; environment: "test" | "production";
  objectKey: string; attemptId: string; uploadId: string; name: string; declaredType: string;
  contentType: string; expectedBytes: number; size: number; chargedBytes: number;
  status: FileStatus; revision: string; writerDone: number; cancelRequested: number;
  expiresAt: string; createdAt: string; updatedAt: string;
}
type MetadataRow = Pick<FileRow, "id" | "functionId" | "environment" | "name" | "contentType" | "size" | "expectedBytes" | "status" | "revision" | "createdAt" | "updatedAt">;
type NullableMetadataRow = { [K in keyof MetadataRow]: MetadataRow[K] | null };
const COLUMNS = `id, owner_id AS ownerId, function_id AS functionId, environment, object_key AS objectKey,
 attempt_id AS attemptId, upload_id AS uploadId, name, declared_type AS declaredType, content_type AS contentType,
 expected_bytes AS expectedBytes, size, charged_bytes AS chargedBytes, status, revision, writer_done AS writerDone,
 cancel_requested AS cancelRequested, expires_at AS expiresAt, created_at AS createdAt, updated_at AS updatedAt`;
const METADATA_COLUMNS = `o.id AS id, o.function_id AS functionId, o.environment AS environment, o.name AS name,
 o.content_type AS contentType, o.size AS size, o.expected_bytes AS expectedBytes, o.status AS status,
 o.revision AS revision, o.created_at AS createdAt, o.updated_at AS updatedAt`;
const scopeParams = (scope: FileScope): SqlValue[] => [scope.ownerId, scope.functionId, scope.environment];
const unavailable = () => new FileError(503, "FILE_STORAGE_UNAVAILABLE", "文件服务暂时不可用，请稍后重试。");
const conflict = () => new FileError(409, "FILE_CONFLICT", "文件已被修改、取消或删除，请刷新后重试。");
const notFound = () => new FileError(404, "FILE_NOT_FOUND", "当前空间中没有此文件或上传会话。");
export function normalizeFileError(error: unknown): FileError {
  if (error instanceof FileError) return error;
  const message = error instanceof Error ? error.message : "";
  if (message.includes("FILE_QUOTA_EXCEEDED")) return new FileError(413, "FILE_QUOTA_EXCEEDED", "文件容量或文件数量已达到账户上限。");
  if (message.includes("FILE_UPLOAD_LIMIT")) return new FileError(429, "FILE_RATE_LIMIT", "当前账户最多同时进行两个上传，请先完成或取消现有上传。");
  if (message.includes("FILE_NAMESPACE_NOT_FOUND")) return notFound();
  return unavailable();
}
export function validateFileName(value: unknown, allowEmpty = false): string {
  if (typeof value === "string") value = value.normalize("NFC");
  if (typeof value !== "string" || (!allowEmpty && !value.trim()) ||
      /[\u0000-\u001f\u007f/\\]/.test(value) || encoder.encode(value).length > FILE_LIMITS.nameBytes ||
      value.includes("\ufffd") || (typeof value.isWellFormed === "function" && !value.isWellFormed())) {
    throw new FileError(400, "FILE_INVALID_REQUEST", "文件名须为有效文字，最多 200 UTF-8 字节，且不能含路径分隔符或控制字符。");
  }
  return value.normalize("NFC");
}
function id(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new FileError(400, "FILE_INVALID_REQUEST", "文件或上传标识无效。");
  return value;
}
function revision(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f-]{36}$/i.test(value)) throw new FileError(400, "FILE_INVALID_REQUEST", "请提供文件当前的 revision。");
  return value;
}
function freezeScope(value: FileScope): FileScope {
  if (!value || typeof value.ownerId !== "string" || !value.ownerId || value.ownerId.length > 1024 ||
      typeof value.functionId !== "string" || !value.functionId || value.functionId.length > 1024 || !["test", "production"].includes(value.environment)) throw notFound();
  return Object.freeze({ ownerId: value.ownerId, functionId: value.functionId, environment: value.environment });
}
export async function assertFileScope(db: SqlDatabase, scope: FileScope): Promise<void> {
  if (!await db.first("SELECT id FROM functions WHERE id = ? AND owner_id = ?", [scope.functionId, scope.ownerId])) throw notFound();
}
export function fileMetadata(row: MetadataRow, routePrefix = "/api"): FileMetadata {
  return { id: row.id, name: row.name, contentType: row.contentType, size: row.status === "ready" ? row.size : row.expectedBytes,
    status: row.status, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt,
    ...(row.status === "ready" ? { downloadPath: `${routePrefix}/functions/${encodeURIComponent(row.functionId)}/files/${row.id}/content?environment=${row.environment}` } : {}) };
}
async function digest(value: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))), x => x.toString(16).padStart(2, "0")).join("");
}
async function cursorBinding(scope: FileScope, prefix: string, status: string) { return digest(JSON.stringify([scope.ownerId, scope.functionId, scope.environment, prefix, status])); }
function encodeCursor(binding: string, lastId: string): string { return btoa(JSON.stringify([1, binding, lastId])).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_"); }
function decodeCursor(value: unknown, binding: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  try {
    if (typeof value !== "string" || value.length > FILE_LIMITS.cursorBytes || !/^[A-Za-z0-9_-]+$/.test(value)) throw 0;
    const parsed = JSON.parse(atob(value.replace(/-/g, "+").replace(/_/g, "/")));
    if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== 1 || parsed[1] !== binding) throw 0;
    const result = id(parsed[2]);
    if (encodeCursor(binding, result) !== value) throw 0;
    return result;
  } catch { throw new FileError(400, "FILE_INVALID_CURSOR", "分页游标与当前函数、环境或筛选条件不匹配。"); }
}
export async function getFileRow(db: SqlDatabase, scope: FileScope, fileId: string): Promise<FileRow | null> {
  return db.first<FileRow>(`SELECT ${COLUMNS} FROM file_objects WHERE owner_id = ? AND function_id = ? AND environment = ? AND id = ?`, [...scopeParams(scope), id(fileId)]);
}
async function getReadyFile(db: SqlDatabase, scope: FileScope, fileId: string, routePrefix?: string): Promise<FileMetadata | null> {
  const row = await db.first<NullableMetadataRow>(`SELECT ${METADATA_COLUMNS} FROM functions f LEFT JOIN file_objects o
    ON o.function_id=f.id AND o.owner_id=f.owner_id AND o.environment=? AND o.id=? AND o.status='ready'
    WHERE f.id=? AND f.owner_id=?`, [scope.environment, fileId, scope.functionId, scope.ownerId]);
  if (!row) throw notFound();
  return row.id === null ? null : fileMetadata(row as MetadataRow, routePrefix);
}
export async function listFiles(db: SqlDatabase, scope: FileScope, options: { prefix?: unknown; cursor?: unknown; limit?: unknown; status?: unknown } = {}, routePrefix?: string) {
  const prefix = validateFileName(options.prefix ?? "", true);
  const status = options.status ?? "ready";
  if (!["all", "pending", "uploading", "ready", "reconciling", "deleting"].includes(String(status))) throw new FileError(400, "FILE_INVALID_REQUEST", "文件状态筛选无效。");
  const limit = options.limit === undefined ? FILE_LIMITS.defaultListLimit : options.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > FILE_LIMITS.listLimit) throw new FileError(400, "FILE_INVALID_REQUEST", "每页数量须为 1 至 50。");
  const binding = await cursorBinding(scope, prefix, String(status));
  const after = decodeCursor(options.cursor, binding);
  const rows = await db.all<NullableMetadataRow>(`SELECT ${METADATA_COLUMNS} FROM functions f LEFT JOIN file_objects o
    ON o.function_id=f.id AND o.owner_id=f.owner_id AND o.environment=?
    AND substr(o.name,1,length(?))=? COLLATE BINARY AND (?='all' OR o.status=?) AND (? IS NULL OR o.id>?)
    WHERE f.id=? AND f.owner_id=? ORDER BY o.id LIMIT ?`,
    [scope.environment, prefix, prefix, String(status), String(status), after, after, scope.functionId, scope.ownerId, limit + 1]);
  if (!rows.length) throw notFound();
  const present = rows.filter((row): row is MetadataRow => row.id !== null);
  const items = present.slice(0, limit).map(row => fileMetadata(row, routePrefix));
  return { items, nextCursor: present.length > limit ? encodeCursor(binding, items[items.length - 1].id) : null };
}
export async function fileStats(db: SqlDatabase, scope: Pick<FileScope, "ownerId"> & Partial<FileScope>): Promise<FileStats> {
  const scoped = !!scope.functionId;
  const row = await db.first<FileStats>(`SELECT COUNT(*) AS count,
    COALESCE(SUM(CASE WHEN status = 'ready' THEN size ELSE 0 END), 0) AS totalBytes,
    COALESCE(SUM(CASE WHEN status <> 'ready' THEN charged_bytes ELSE 0 END), 0) AS reservedBytes,
    COALESCE(SUM(CASE WHEN status <> 'ready' THEN 1 ELSE 0 END), 0) AS pendingCount
    FROM file_objects WHERE owner_id = ?${scoped ? " AND function_id = ? AND environment = ?" : ""}`,
    scoped ? [scope.ownerId, scope.functionId!, scope.environment!] : [scope.ownerId]);
  return row ?? { count: 0, totalBytes: 0, reservedBytes: 0, pendingCount: 0 };
}

/** Snapshot only ordinary own data fields, without invoking guest accessors. */
function capabilityRequest(input: unknown, readOnly: boolean): FileRequest {
  const invalid = () => new FileError(400, "FILE_INVALID_REQUEST", "文件操作参数无效。");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== null && prototype !== Object.prototype) throw invalid();
  const values: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string") throw invalid();
    const property = Object.getOwnPropertyDescriptor(input, key);
    if (!property || !property.enumerable || !Object.hasOwn(property, "value")) throw invalid();
    values[key] = property.value;
  }
  const allowed = values.op === "get" ? ["op", "fileId"]
    : values.op === "list" ? ["op", "prefix", "cursor", "limit"]
    : !readOnly && values.op === "createUpload" ? ["op", "name", "size", "contentType", "requestId"]
    : !readOnly && (values.op === "getUpload" || values.op === "cancelUpload") ? ["op", "uploadId"] : [];
  if (!allowed.length || Object.keys(values).some(key => !allowed.includes(key))) throw invalid();
  return Object.freeze(values) as unknown as FileRequest;
}

function createFileCapability(db: SqlDatabase, store: FileObjectStore | undefined, inputScope: FileScope, options: { uploadsEnabled?: boolean; routePrefix?: string }, readOnly: boolean): { dispatch: FileDispatch; close(): void } {
  const scope = freezeScope(inputScope);
  const uploadsEnabled = options.uploadsEnabled !== false;
  let active = true;
  let count = 0;
  const assertActive = () => { if (!active) throw new FileError(409, "FILE_CLOSED", "本次执行已经结束。"); };
  // Check both sides of every host operation. Closing cannot undo a request
  // already submitted to a provider, but it prevents every subsequent one,
  // including retry and reconciliation work inside the shared service methods.
  const guarded = async <T>(operation: () => Promise<T>): Promise<T> => {
    assertActive();
    try { return await operation(); } finally { assertActive(); }
  };
  const guardedDb: SqlDatabase = {
    all: <T>(sql: string, params?: SqlValue[]) => guarded(() => db.all<T>(sql, params)),
    first: <T>(sql: string, params?: SqlValue[]) => guarded(() => db.first<T>(sql, params)),
    run: (sql, params) => guarded(() => db.run(sql, params)),
    batch: statements => guarded(() => db.batch(statements)),
  };
  const guardedStore: FileObjectStore | undefined = store ? {
    kind: store.kind,
    putNew: (key, body, putOptions) => guarded(() => store.putNew(key, body, putOptions)),
    head: key => guarded(() => store.head(key)),
    get: key => guarded(() => store.get(key)),
    delete: key => guarded(() => store.delete(key)),
    seal: key => guarded(() => store.seal(key)),
  } : undefined;
  return {
    async dispatch(input: FileRequest): Promise<JsonValue> {
      assertActive();
      if (++count > FILE_LIMITS.operationsPerInvocation) throw new FileError(429, "FILE_OPERATION_LIMIT", "本次执行的文件操作次数已达到上限。");
      try {
        const request = capabilityRequest(input, readOnly);
        let value: unknown;
        if (request.op === "get") {
          const fileId = id(request.fileId);
          value = await getReadyFile(guardedDb, scope, fileId, options.routePrefix);
        } else if (request.op === "list") value = await listFiles(guardedDb, scope, request, options.routePrefix);
        else if (request.op === "createUpload") {
          if (!uploadsEnabled) throw new FileError(503, "FILE_UPLOADS_DISABLED", "当前暂停新上传，已有文件仍可读取与清理。");
          if (!guardedStore) throw unavailable();
          value = await initializeUpload(guardedDb, scope, { name: request.name, size: request.size, contentType: request.contentType, requestId: request.requestId }, options.routePrefix);
        } else if (request.op === "getUpload") value = await getUpload(guardedDb, scope, id(request.uploadId), options.routePrefix);
        else {
          if (!guardedStore) throw unavailable();
          value = await cancelUpload(guardedDb, guardedStore, scope, id(request.uploadId));
        }
        assertActive(); return value as JsonValue;
      } catch (error) { assertActive(); throw normalizeFileError(error); }
    },
    close() { active = false; },
  };
}

/** Compatibility capability: ready metadata only, with no upload mutations. */
export function createFileReader(db: SqlDatabase, scope: FileScope): { dispatch: FileDispatch; close(): void } {
  return createFileCapability(db, undefined, scope, {}, true);
}

/** Trusted scope-bound upload sessions. File bytes still use the HTTP service. */
export function createFileService(db: SqlDatabase, store: FileObjectStore, scope: FileScope, options: { uploadsEnabled?: boolean; routePrefix?: string } = {}): { dispatch: FileDispatch; close(): void } {
  return createFileCapability(db, store, scope, options, false);
}

export async function getUpload(db: SqlDatabase, scope: FileScope, uploadId: string, routePrefix = "/api") {
  const row = await db.first<NullableMetadataRow & { uploadId: string; fileId: string; operationStatus: UploadStatus; expiresAt: string; errorCode: string | null }>(
    `SELECT ${METADATA_COLUMNS}, p.id AS uploadId, p.file_id AS fileId, p.status AS operationStatus,
      p.expires_at AS expiresAt, p.error_code AS errorCode
     FROM functions f JOIN file_operations p
      ON p.function_id=f.id AND p.owner_id=f.owner_id AND p.environment=? AND p.id=?
     LEFT JOIN file_objects o
      ON o.id=p.file_id AND o.function_id=p.function_id AND o.owner_id=p.owner_id AND o.environment=p.environment
     WHERE f.id=? AND f.owner_id=?`, [scope.environment, id(uploadId), scope.functionId, scope.ownerId]);
  if (!row) throw notFound();
  return { uploadId: row.uploadId, fileId: row.fileId, status: row.status ?? row.operationStatus,
    uploadUrl: `${routePrefix}/functions/${encodeURIComponent(scope.functionId)}/files/uploads/${row.uploadId}/content?environment=${scope.environment}`,
    expiresAt: row.expiresAt, file: row.id === null ? null : fileMetadata(row as MetadataRow, routePrefix),
    ...(row.errorCode ? { error: { code: row.errorCode, message: "上传未完成，请查询状态或执行检查清理后重试。" } } : {}) };
}

export async function initializeUpload(db: SqlDatabase, inputScope: FileScope, input: Record<string, unknown>, routePrefix?: string) {
  const scope = freezeScope(inputScope);
  await assertFileScope(db, scope);
  const name = validateFileName(input.name);
  const size = input.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new FileError(400, "FILE_INVALID_REQUEST", "size 必须是非负整数字节数。");
  if (size > FILE_LIMITS.fileBytes) throw new FileError(413, "FILE_TOO_LARGE", "单个文件不能超过 10 MiB。");
  const requestId = id(input.requestId);
  const contentType = input.contentType === undefined ? "application/octet-stream" : input.contentType;
  if (typeof contentType !== "string" || contentType.length > 100 || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(contentType)) throw new FileError(400, "FILE_INVALID_REQUEST", "contentType 无效。");
  const fingerprint = await digest(JSON.stringify([name, size, contentType.toLowerCase()]));
  async function duplicate() {
    const old = await db.first<{ id: string; fingerprint: string }>("SELECT id, fingerprint FROM file_operations WHERE owner_id = ? AND function_id = ? AND environment = ? AND request_id = ?", [...scopeParams(scope), requestId]);
    if (!old) return null;
    if (old.fingerprint !== fingerprint) throw new FileError(409, "IDEMPOTENCY_CONFLICT", "相同 requestId 已用于不同上传参数，请使用新的 requestId。");
    return getUpload(db, scope, old.id, routePrefix);
  }
  const old = await duplicate(); if (old) return { ...old, reused: true };
  const minute = Math.floor(Date.now() / 60_000);
  const rate = await db.first<{ hits: number }>(`INSERT INTO rate_limits(key,bucket,hits) VALUES(?,?,1)
    ON CONFLICT(key) DO UPDATE SET bucket=excluded.bucket,hits=CASE WHEN rate_limits.bucket=excluded.bucket THEN rate_limits.hits+1 ELSE 1 END RETURNING hits`, [`file-init:${scope.ownerId}`, minute]);
  if (!rate || rate.hits > FILE_LIMITS.uploadsPerMinute) throw new FileError(429, "FILE_RATE_LIMIT", "上传初始化过于频繁，请稍后重试。");
  const fileId = `file_${uuid()}`;
  const uploadId = `upload_${uuid()}`;
  const attemptId = uuid();
  const key = `objects/${await digest(scope.ownerId)}/${await digest(scope.functionId)}/${scope.environment}/${fileId}/${attemptId}`;
  const now = nowIso();
  const expires = later(FILE_LIMITS.sessionMs);
  try {
    await db.batch([
      { sql: `INSERT INTO file_objects(id,owner_id,function_id,environment,object_key,attempt_id,upload_id,name,declared_type,
        expected_bytes,size,charged_bytes,status,revision,writer_done,cancel_requested,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,0,?,'pending',?,1,0,?,?,?)`,
        params: [fileId, ...scopeParams(scope), key, attemptId, uploadId, name, contentType.toLowerCase(), size, size, uuid(), expires, now, now] },
      { sql: `INSERT INTO file_operations(id,owner_id,function_id,environment,file_id,object_key,attempt_id,request_id,fingerprint,status,
        next_retry_at,expires_at,retention_until,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?)`,
        params: [uploadId, ...scopeParams(scope), fileId, key, attemptId, requestId, fingerprint, expires, expires, later(FILE_LIMITS.resultRetentionMs), now, now] },
    ]);
  } catch (error) {
    const replay = await duplicate();
    if (replay) return { ...replay, reused: true };
    throw normalizeFileError(error);
  }
  return { ...await getUpload(db, scope, uploadId, routePrefix), reused: false };
}

function sniff(bytes: Uint8Array, declared: string): string {
  const png = bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((x, i) => bytes[i] === x);
  const jpeg = bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const webp = bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  const detected = png ? "image/png" : jpeg ? "image/jpeg" : webp ? "image/webp" : "application/octet-stream";
  if (["image/png", "image/jpeg", "image/webp"].includes(declared) && detected !== declared) throw new FileError(415, "FILE_TYPE_MISMATCH", "文件内容与声明的图片类型不匹配。");
  return detected;
}

/** Keeps only an initial bounded signature and the current stream chunk. */
async function checkedStream(body: ReadableStream<Uint8Array>, expected: number, declared: string, signal: AbortSignal) {
  const reader = body.getReader();
  let count = 0;
  let ended = false;
  let released = false;
  const signature = new Uint8Array(12);
  let signatureBytes = 0;
  const queued: Uint8Array[] = [];
  async function close(reason?: unknown) {
    if (released) return;
    released = true;
    await reader.cancel(reason).catch(() => {});
    reader.releaseLock();
  }
  async function read() {
    if (signal.aborted) throw signal.reason;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const next = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new FileError(408, "UPLOAD_TIMEOUT", "上传长时间没有收到数据，请重试。")), FILE_LIMITS.idleTimeoutMs);
          onAbort = () => reject(signal.reason ?? new FileError(409, "UPLOAD_CANCELLED", "上传已取消。"));
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      if (next.done) {
        ended = true;
        if (count !== expected) throw new FileError(400, "FILE_SIZE_MISMATCH", "实际文件大小与声明不一致。");
      } else {
        if (!(next.value instanceof Uint8Array)) throw new FileError(400, "FILE_INVALID_REQUEST", "文件字节流格式无效。");
        count += next.value.byteLength;
        if (count > expected || count > FILE_LIMITS.fileBytes) throw new FileError(413, "FILE_SIZE_MISMATCH", "实际文件大小超过声明或上传限额。");
      }
      return next;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
  try {
    while (signatureBytes < 12 && !ended) {
      const next = await read();
      if (!next.done) {
        const size = Math.min(12 - signatureBytes, next.value.byteLength);
        signature.set(next.value.subarray(0, size), signatureBytes);
        signatureBytes += size;
        if (next.value.byteLength) queued.push(next.value);
      }
    }
    const contentType = sniff(signature.subarray(0, signatureBytes), declared);
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (signal.aborted) throw signal.reason;
          if (queued.length) { controller.enqueue(queued.shift()!); return; }
          if (ended) { await close(); controller.close(); return; }
          const next = await read();
          if (next.done) { await close(); controller.close(); }
          else controller.enqueue(next.value);
        } catch (error) { await close(error); controller.error(error); }
      },
      async cancel(reason) { await close(reason); },
    });
    return { stream, contentType, close };
  } catch (error) { await close(error); throw error; }
}

export async function uploadBytes(db: SqlDatabase, store: FileObjectStore, scope: FileScope, uploadId: string, body: ReadableStream<Uint8Array> | null, requestSignal?: AbortSignal, routePrefix?: string) {
  const session = await getUpload(db, scope, uploadId, routePrefix);
  if (session.status === "ready" && session.file) { await body?.cancel().catch(() => {}); return { file: session.file, reused: true }; }
  if (session.status !== "pending") throw new FileError(409, "UPLOAD_IN_PROGRESS", "该会话已开始或结束，请查询上传状态。");
  if (!body) body = new ReadableStream({ start(controller) { controller.close(); } });
  const now = nowIso();
  const row = await db.first<FileRow>(`UPDATE file_objects SET status='uploading',writer_done=0,revision=?,expires_at=?,updated_at=?
    WHERE upload_id=? AND owner_id=? AND function_id=? AND environment=? AND status='pending' AND expires_at > ?
    RETURNING ${COLUMNS}`, [uuid(), later(FILE_LIMITS.uploadTimeoutMs + 5000), now, uploadId, ...scopeParams(scope), now]);
  if (!row) throw conflict();
  const abort = new AbortController();
  const total = setTimeout(() => abort.abort(new FileError(408, "UPLOAD_TIMEOUT", "上传超过整体时限，请查询结果后重试。")), FILE_LIMITS.uploadTimeoutMs);
  const onAbort = () => abort.abort(new FileError(409, "UPLOAD_CANCELLED", "上传连接已断开，请查询上传状态。"));
  requestSignal?.addEventListener("abort", onAbort, { once: true });
  if (requestSignal?.aborted) onAbort();
  let checked: Awaited<ReturnType<typeof checkedStream>> | undefined;
  let putStarted = false;
  let putSucceeded = false;
  let putSettled = false;
  try {
    const operation = await db.run(`UPDATE file_operations SET status='uploading',expires_at=?,updated_at=? WHERE id=?
      AND EXISTS(SELECT 1 FROM file_objects WHERE id=? AND status='uploading' AND cancel_requested=0 AND attempt_id=?)`,
      [row.expiresAt, now, uploadId, row.id, row.attemptId]);
    if (!operation.changes) throw new FileError(409, "UPLOAD_CANCELLED", "上传会话已取消。");
    checked = await checkedStream(body, row.expectedBytes, row.declaredType, abort.signal);
    putStarted = true;
    let stopWaiting: (() => void) | undefined;
    const pending = store.putNew(row.objectKey, checked.stream, { size: row.expectedBytes, contentType: checked.contentType, signal: abort.signal })
      .then(value => { putSettled = true; putSucceeded = true; return value; }, error => { putSettled = true; throw error; });
    void pending.catch(() => {});
    const write = await Promise.race([pending, new Promise<never>((_, reject) => {
      stopWaiting = () => reject(abort.signal.reason ?? new FileError(408, "UPLOAD_TIMEOUT", "上传结果尚未确认。"));
      abort.signal.addEventListener("abort", stopWaiting, { once: true });
      if (abort.signal.aborted) stopWaiting();
    })]).finally(() => { if (stopWaiting) abort.signal.removeEventListener("abort", stopWaiting); });
    putSucceeded = true;
    if (write.size !== row.expectedBytes || write.sealed) throw unavailable();
    const doneAt = nowIso();
    await db.batch([
      { sql: `UPDATE file_objects SET status='ready',size=?,content_type=?,writer_done=1,revision=?,updated_at=?
        WHERE id=? AND attempt_id=? AND status='uploading' AND cancel_requested=0`,
        params: [write.size, checked.contentType, uuid(), doneAt, row.id, row.attemptId] },
      { sql: `UPDATE file_operations SET status='ready',error_code=NULL,updated_at=? WHERE id=?
        AND EXISTS(SELECT 1 FROM file_objects WHERE id=? AND status='ready' AND attempt_id=?)`, params: [doneAt, uploadId, row.id, row.attemptId] },
    ]);
    const result = await getFileRow(db, scope, row.id);
    if (!result || result.status !== "ready") throw new FileError(409, "UPLOAD_CANCELLED", "上传已被取消，文件正在清理。");
    return { file: fileMetadata(result, routePrefix), reused: false };
  } catch (error) {
    const normalized = normalizeFileError(error);
    const definitive = !putStarted || putSucceeded || (store.kind === "local" && putSettled);
    const invalidContent = ["FILE_SIZE_MISMATCH", "FILE_TYPE_MISMATCH", "FILE_INVALID_REQUEST"].includes(normalized.code);
    await db.batch([
      { sql: `UPDATE file_objects SET status=CASE WHEN cancel_requested=1 OR ?=1 THEN 'deleting' ELSE 'reconciling' END,
        cancel_requested=CASE WHEN ?=1 THEN 1 ELSE cancel_requested END,
        writer_done=CASE WHEN ?=1 THEN 1 ELSE writer_done END,revision=?,updated_at=? WHERE id=? AND attempt_id=? AND status<>'ready'`,
        params: [definitive || invalidContent ? 1 : 0, invalidContent ? 1 : 0, definitive ? 1 : 0, uuid(), nowIso(), row.id, row.attemptId] },
      { sql: `UPDATE file_operations SET status=COALESCE((SELECT status FROM file_objects WHERE id=?),status),error_code=?,updated_at=? WHERE id=? AND status<>'ready'`,
        params: [row.id, normalized.code, nowIso(), uploadId] },
    ]).catch(() => {});
    // Reconciliation is safe even if a provider's failed PUT has an ambiguous
    // result: cancellation uses create-once write guards before releasing quota.
    await reconcileFiles(db, store, { ...scope, limit: 1, fileId: row.id }).catch(() => {});
    throw normalized;
  } finally {
    clearTimeout(total);
    requestSignal?.removeEventListener("abort", onAbort);
    await checked?.close().catch(() => {});
  }
}

export async function renameFile(db: SqlDatabase, scope: FileScope, fileId: string, name: unknown, expected: unknown, routePrefix?: string) {
  const row = await db.first<FileRow>(`UPDATE file_objects SET name=?,revision=?,updated_at=? WHERE id=? AND owner_id=? AND function_id=?
    AND environment=? AND status='ready' AND revision=? RETURNING ${COLUMNS}`, [validateFileName(name), uuid(), nowIso(), id(fileId), ...scopeParams(scope), revision(expected)]);
  if (!row) {
    if (!await getFileRow(db, scope, fileId)) throw notFound();
    throw conflict();
  }
  return fileMetadata(row, routePrefix);
}

export async function cancelUpload(db: SqlDatabase, store: FileObjectStore, scope: FileScope, uploadId: string) {
  const session = await getUpload(db, scope, uploadId);
  if (session.status === "deleted" || session.status === "failed") return { deleted: true, pending: false };
  if (session.status === "ready") throw new FileError(409, "FILE_CONFLICT", "文件已经上传成功，请携带 revision 删除文件。");
  await db.batch([
    { sql: "UPDATE file_objects SET cancel_requested=1,status='deleting',revision=?,updated_at=? WHERE id=? AND status<>'ready'", params: [uuid(), nowIso(), session.fileId] },
    { sql: "UPDATE file_operations SET status='deleting',updated_at=? WHERE id=? AND status<>'ready'", params: [nowIso(), uploadId] },
  ]);
  await reconcileFiles(db, store, { ...scope, limit: 1, fileId: session.fileId });
  const remaining = await getFileRow(db, scope, session.fileId);
  if (remaining?.status === "ready") throw conflict();
  return { deleted: !remaining, pending: !!remaining };
}

export async function deleteFile(db: SqlDatabase, store: FileObjectStore, scope: FileScope, fileId: string, expected: unknown) {
  const existing = await getFileRow(db, scope, id(fileId));
  if (!existing) throw notFound();
  if (existing.revision !== revision(expected)) throw conflict();
  const changed = await db.run("UPDATE file_objects SET status='deleting',cancel_requested=1,revision=?,updated_at=? WHERE id=? AND revision=?", [uuid(), nowIso(), fileId, expected as string]);
  if (!changed.changes) throw conflict();
  await db.run("UPDATE file_operations SET status='deleting',updated_at=? WHERE file_id=?", [nowIso(), fileId]);
  await reconcileFiles(db, store, { ...scope, limit: 1, fileId });
  const remaining = await getFileRow(db, scope, fileId);
  return { deleted: !remaining, pending: !!remaining };
}

export interface ReconcileOptions { ownerId: string; functionId?: string; environment?: "test" | "production"; fileId?: string; limit?: number }
export async function reconcileFiles(db: SqlDatabase, store: FileObjectStore, options: ReconcileOptions) {
  const limit = options.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new FileError(400, "FILE_INVALID_REQUEST", "每次最多检查 20 个任务。");
  const params: SqlValue[] = [options.ownerId];
  let where = "owner_id=?";
  if (options.functionId) { where += " AND function_id=?"; params.push(options.functionId); }
  if (options.environment) { where += " AND environment=?"; params.push(options.environment); }
  if (options.fileId) { where += " AND id=?"; params.push(options.fileId); }
  const now = nowIso();
  const rows = await db.all<FileRow>(`SELECT ${COLUMNS} FROM file_objects WHERE ${where}
    AND (status IN ('deleting','reconciling') OR (status IN ('pending','uploading') AND expires_at<=?)) ORDER BY updated_at LIMIT ?`, [...params, now, limit]);
  const startedAt = Date.now();
  const summary = { checked: 0, deleted: 0, recovered: 0, pending: 0, fenced: 0 };
  for (let row of rows) {
    if (Date.now() - startedAt >= 5000) { summary.pending += rows.length - summary.checked; break; }
    summary.checked++;
    try {
      const scope: FileScope = { ownerId: row.ownerId, functionId: row.functionId, environment: row.environment };
      if (row.status === "pending" || row.status === "uploading") {
        await db.run("UPDATE file_objects SET status='deleting',cancel_requested=1,revision=?,updated_at=? WHERE id=? AND status=? AND expires_at<=?", [uuid(), now, row.id, row.status, now]);
        const refreshed = await getFileRow(db, scope, row.id);
        if (!refreshed) { summary.deleted++; continue; }
        row = refreshed;
        // A valid upload claim may have renewed the lease after our SELECT.
        // Only a successful expiry transition (or another cleanup) owns it.
        if (row.status === "pending" || row.status === "uploading") { summary.pending++; continue; }
      }
      if (row.status === "ready") continue;
      let object = await store.head(row.objectKey);
      const operation = await db.first<{ errorCode: string | null }>("SELECT error_code AS errorCode FROM file_operations WHERE id=?", [row.uploadId]);
      if (row.status === "reconciling" && !row.cancelRequested && !object && operation?.errorCode === "FILE_CONTENT_MISSING") {
        summary.pending++; continue;
      }
      if (row.status === "reconciling" && !row.cancelRequested && object && !object.sealed && object.size === row.expectedBytes) {
        const downloaded = await store.get(row.objectKey);
        if (downloaded) {
          const abort = new AbortController();
          const timer = setTimeout(() => abort.abort(new FileError(408, "UPLOAD_TIMEOUT", "本次核对达到时间预算，请再次检查。")), Math.max(1, 5000 - (Date.now() - startedAt)));
          let checked: Awaited<ReturnType<typeof checkedStream>>;
          try {
            checked = await checkedStream(downloaded.body, row.expectedBytes, row.declaredType, abort.signal);
            // Recheck the entire bounded object before recovering a previously
            // ambiguous write. No partial object is promoted to ready.
            const reader = checked.stream.getReader();
            try { while (!(await reader.read()).done) {} } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
          } finally { clearTimeout(timer); }
          await db.batch([
            { sql: "UPDATE file_objects SET status='ready',size=expected_bytes,content_type=?,writer_done=1,revision=?,updated_at=? WHERE id=? AND status='reconciling' AND cancel_requested=0 AND attempt_id=?", params: [checked.contentType, uuid(), nowIso(), row.id, row.attemptId] },
            { sql: "UPDATE file_operations SET status='ready',error_code=NULL,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM file_objects WHERE id=? AND status='ready')", params: [nowIso(), row.uploadId, row.id] },
          ]);
          if ((await getFileRow(db, scope, row.id))?.status === "ready") { summary.recovered++; continue; }
        }
      }
      // Any unresolved attempt being abandoned is permanently fenced if its
      // object has not committed. A late create-once write cannot pass the guard.
      await db.run("UPDATE file_objects SET status='deleting',cancel_requested=1,revision=?,updated_at=? WHERE id=? AND status<>'ready'", [uuid(), nowIso(), row.id]);
      const current = await getFileRow(db, scope, row.id);
      if (!current || current.status === "ready") { summary.pending++; continue; }
      let fenced = false;
      if (!current.writerDone) {
        object = await store.seal(current.objectKey);
        fenced = object.sealed === true;
      }
      if (!fenced) await store.delete(current.objectKey);
      const finished = nowIso();
      await db.batch([
        { sql: "UPDATE file_operations SET status='deleted',fenced=MAX(fenced,?),updated_at=?,next_retry_at=?,retention_until=? WHERE id=?", params: [fenced ? 1 : 0, finished, finished, later(FILE_LIMITS.resultRetentionMs), current.uploadId] },
        { sql: "DELETE FROM file_objects WHERE id=? AND status='deleting' AND cancel_requested=1", params: [current.id] },
      ]);
      summary.deleted++;
      if (fenced) summary.fenced++;
    } catch (error) {
      summary.pending++;
      await db.run("UPDATE file_operations SET attempts=attempts+1,error_code=?,next_retry_at=?,updated_at=? WHERE id=?", [normalizeFileError(error).code, later(60_000), nowIso(), row.uploadId]).catch(() => {});
    }
  }
  // Zero-byte guards and their operation rows are intentionally retained. Never
  // remove a guard simply because a wall-clock grace period elapsed.
  await db.run("DELETE FROM file_operations WHERE owner_id=? AND fenced=0 AND status IN ('deleted','failed') AND retention_until<?", [options.ownerId, now]).catch(() => {});
  return summary;
}
