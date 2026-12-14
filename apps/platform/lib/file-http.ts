import type { SqlDatabase } from "./database";
import type { FileObjectStore } from "./file-store";
import { FILE_LIMITS, FileError, type FileScope } from "./file-types";
import { assertFileScope, cancelUpload, deleteFile, fileMetadata, fileStats, getFileRow, getUpload, initializeUpload, listFiles, normalizeFileError, reconcileFiles, renameFile, uploadBytes } from "./file-service";

export interface FileHttpDependencies { db: SqlDatabase; store?: FileObjectStore; ownerId: string; uploadsEnabled?: boolean; routePrefix?: string; tenantId?: string }
function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store", "x-content-type-options": "nosniff", ...headers } });
}
async function readObject(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) return {};
  const reader = request.body.getReader();
  let count = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      count += next.value.byteLength;
      if (count > 16_384) throw new FileError(413, "FILE_INVALID_REQUEST", "文件管理请求不能超过 16 KiB。");
      chunks.push(next.value);
    }
    if (!count) return {};
    const bytes = new Uint8Array(count);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof FileError) throw error;
    throw new FileError(400, "FILE_INVALID_REQUEST", "请求体必须是有效的 JSON 对象。");
  } finally { reader.releaseLock(); }
}
function numberQuery(url: URL, key: string): number | undefined {
  if (!url.searchParams.has(key)) return undefined;
  const value = url.searchParams.get(key)!;
  if (!/^\d+$/.test(value)) throw new FileError(400, "FILE_INVALID_REQUEST", `${key} 须为正整数。`);
  return Number(value);
}
const unavailable = () => new FileError(503, "FILE_STORAGE_UNAVAILABLE", "文件存储尚未准备完成。");

/** Dedicated raw-byte routes are handled before the ordinary JSON API. */
export async function handleFileRequest(request: Request, deps: FileHttpDependencies): Promise<Response | null> {
  const url = new URL(request.url);
  const match = url.pathname.replace(/\/+$/, "").match(/^\/api\/functions\/([^/]+)\/files(?:\/(.*))?$/);
  if (!match) return null;
  try {
    if (!deps.ownerId) throw new FileError(401, "UNAUTHORIZED", "请先登录。");
    const origin = request.headers.get("origin");
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && origin && origin !== url.origin) throw new FileError(403, "CROSS_ORIGIN", "不允许跨站写入请求。");
    const environment = url.searchParams.get("environment");
    if (environment !== "test" && environment !== "production") throw new FileError(400, "FILE_INVALID_REQUEST", "请显式指定 environment=test 或 production。");
    const scope: FileScope = { ownerId: deps.ownerId, functionId: decodeURIComponent(match[1]), environment };
    await assertFileScope(deps.db, scope);
    if (!deps.store) throw unavailable();
    const store = deps.store;
    const tail = match[2] ?? "";

    if (!tail && request.method === "GET") {
      const page = await listFiles(deps.db, scope, { prefix: url.searchParams.get("prefix") ?? "", cursor: url.searchParams.get("cursor"), limit: numberQuery(url, "limit"), status: url.searchParams.get("status") ?? "ready" }, deps.routePrefix);
      const [stats, account] = await Promise.all([fileStats(deps.db, scope), fileStats(deps.db, { ownerId: scope.ownerId })]);
      return json({ ...page, stats, account, limits: FILE_LIMITS, environment, uploadsEnabled: deps.uploadsEnabled !== false });
    }
    if (tail === "uploads" && request.method === "POST") {
      if (deps.uploadsEnabled === false) throw new FileError(503, "FILE_UPLOADS_DISABLED", "当前暂停新上传，已有文件仍可读取与清理。");
      const result = await initializeUpload(deps.db, scope, await readObject(request), deps.routePrefix);
      return json(result, result.reused ? 200 : 201);
    }
    if (tail === "reconcile" && request.method === "POST") {
      const body = await readObject(request);
      return json(await reconcileFiles(deps.db, store, { ...scope, limit: body.limit === undefined ? 10 : Number(body.limit) }));
    }
    if (tail === "export" && request.method === "GET") {
      const items = [];
      let cursor: string | null = null;
      do {
        const page = await listFiles(deps.db, scope, { limit: FILE_LIMITS.listLimit, status: "all", cursor }, deps.routePrefix);
        items.push(...page.items); cursor = page.nextCursor;
      } while (cursor && items.length <= FILE_LIMITS.accountFiles);
      if (items.length > FILE_LIMITS.accountFiles) throw unavailable();
      return json({ format: "cloudfn-files-manifest-v1", exportedAt: new Date().toISOString(), functionId: scope.functionId, environment, ...(deps.tenantId ? { tenantId: deps.tenantId } : {}),
        includesFileBytes: false, count: items.length, items }, 200, { "content-disposition": `attachment; filename="cloudfn-files-${environment}.json"` });
    }
    const upload = tail.match(/^uploads\/([A-Za-z0-9_-]{1,128})(\/content)?$/);
    if (upload) {
      if (upload[2] && request.method === "PUT") {
        if (deps.uploadsEnabled === false) throw new FileError(503, "FILE_UPLOADS_DISABLED", "当前暂停新上传。");
        const advertised = request.headers.get("content-length");
        if (advertised !== null && (!/^\d+$/.test(advertised) || Number(advertised) > FILE_LIMITS.fileBytes)) throw new FileError(413, "FILE_TOO_LARGE", "上传长度无效或超过 10 MiB。");
        const result = await uploadBytes(deps.db, store, scope, upload[1], request.body, request.signal, deps.routePrefix);
        return json({ file: result.file }, result.reused ? 200 : 201);
      }
      if (!upload[2] && request.method === "GET") return json(await getUpload(deps.db, scope, upload[1], deps.routePrefix));
      if (!upload[2] && request.method === "DELETE") {
        const result = await cancelUpload(deps.db, store, scope, upload[1]);
        return json(result, result.pending ? 202 : 200);
      }
      throw new FileError(405, "METHOD_NOT_ALLOWED", "上传接口不支持此请求方法。");
    }
    const fileMatch = tail.match(/^([A-Za-z0-9_-]{1,128})(\/content)?$/);
    if (fileMatch) {
      const fileId = fileMatch[1];
      const row = await getFileRow(deps.db, scope, fileId);
      if (!row) throw new FileError(404, "FILE_NOT_FOUND", "当前空间中没有此文件。");
      if (fileMatch[2] && ["GET", "HEAD"].includes(request.method)) {
        if (row.status !== "ready") throw new FileError(409, "FILE_NOT_READY", "文件尚未完成上传或正在清理。");
        const object = request.method === "HEAD" ? await store.head(row.objectKey) : await store.get(row.objectKey);
        if (!object || object.sealed || object.size !== row.size) {
          if (object && "body" in object) await (object.body as ReadableStream).cancel().catch(() => {});
          await deps.db.batch([
            { sql: "UPDATE file_objects SET status='reconciling',revision=?,updated_at=? WHERE id=? AND status='ready'", params: [crypto.randomUUID(), new Date().toISOString(), row.id] },
            { sql: "UPDATE file_operations SET status='reconciling',error_code='FILE_CONTENT_MISSING',updated_at=? WHERE id=?", params: [new Date().toISOString(), row.uploadId] },
          ]);
          throw new FileError(503, "FILE_CONTENT_MISSING", "文件内容暂不可用，记录已保留，请检查备份或执行状态修复。");
        }
        const inline = ["image/png", "image/jpeg", "image/webp"].includes(row.contentType) && url.searchParams.get("download") !== "1";
        const name = encodeURIComponent(row.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
        const responseBody = request.method === "HEAD" ? null : "body" in object ? object.body as ReadableStream<Uint8Array> : null;
        return new Response(responseBody, {
          status: 200,
          headers: {
            "content-type": row.contentType,
            "content-length": String(row.size),
            "content-disposition": `${inline ? "inline" : "attachment"}; filename="download"; filename*=UTF-8''${name}`,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
            "referrer-policy": "no-referrer",
            "accept-ranges": "none",
          },
        });
      }
      if (!fileMatch[2] && request.method === "GET") return json({ file: fileMetadata(row, deps.routePrefix) });
      if (!fileMatch[2] && request.method === "PATCH") {
        const body = await readObject(request);
        return json({ file: await renameFile(deps.db, scope, fileId, body.name, body.revision, deps.routePrefix) });
      }
      if (!fileMatch[2] && request.method === "DELETE") {
        const body = await readObject(request);
        const result = await deleteFile(deps.db, store, scope, fileId, body.revision);
        return json(result, result.pending ? 202 : 200);
      }
      throw new FileError(405, "METHOD_NOT_ALLOWED", "文件接口不支持此请求方法。");
    }
    throw new FileError(404, "FILE_NOT_FOUND", "文件接口不存在。");
  } catch (error) {
    const safe = error instanceof URIError ? new FileError(400, "FILE_INVALID_REQUEST", "接口路径无效。") : normalizeFileError(error);
    const result = json({ error: { code: safe.code, message: safe.message } }, safe.status);
    if (request.method === "HEAD") return new Response(null, { status: result.status, headers: result.headers });
    return result;
  }
}
