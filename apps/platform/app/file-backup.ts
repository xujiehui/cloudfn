import { FILE_LIMITS, type FileMetadata, type UploadStatus } from "@cloudfn/contracts/files";

export const BROWSER_BACKUP_FORMAT = "cloudfn-browser-files-backup-v1";
export const RESTORE_MAP_FORMAT = "cloudfn-browser-files-restore-v1";
export const MANIFEST_NAME = "manifest.json";
export const INCOMPLETE_NAME = "INCOMPLETE.json";
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
type Environment = "test" | "production";
// Missing tenantId is accepted only as provenance in older v1 manifests.
export interface BackupScope { tenantId?: string; tenantName?: string; functionId: string; functionName: string; environment: Environment }
export type TenantBackupScope = BackupScope & { tenantId: string };
export interface BackupFile {
  oldFileId: string; name: string; contentType: string; size: number; sha256: string;
  path: string; revision: string; createdAt: string; updatedAt: string;
}
export interface BrowserBackupManifest {
  format: typeof BROWSER_BACKUP_FORMAT; backupId: string; complete: true; createdAt: string;
  source: BackupScope; count: number; totalBytes: number; excludedPendingCount: number; files: BackupFile[];
}
interface WritableFile { write(data: string | Uint8Array<ArrayBuffer>): Promise<void>; close(): Promise<void>; abort(): Promise<void> }
interface LocalFileHandle { getFile(): Promise<File>; createWritable(): Promise<WritableFile> }
export interface BackupDirectory {
  name: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<LocalFileHandle>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<BackupDirectory>;
  removeEntry(name: string): Promise<void>;
  keys(): AsyncIterableIterator<string>;
}
type PickerWindow = Window & { showDirectoryPicker?: (options: { mode: "readwrite"; id: string }) => Promise<BackupDirectory> };
export interface TransferProgress { phase: string; completed: number; total: number; name?: string; directoryName?: string }
interface ExportManifest { format: string; tenantId?: string; functionId: string; environment: Environment; items: FileMetadata[] }
interface Session { uploadId: string; fileId: string; status: UploadStatus; uploadUrl: string; file?: FileMetadata | null }
export interface RestoreEntry {
  oldFileId: string; name: string; sha256: string; requestId: string;
  status: "pending" | "ready" | "uncertain" | "cancelled" | "failed";
  newFileId?: string; uploadId?: string;
}
export interface RestoreMap {
  format: typeof RESTORE_MAP_FORMAT; backupId: string; source: BackupScope;
  target: TenantBackupScope & { origin: string }; complete: boolean; updatedAt: string; entries: RestoreEntry[];
}
export class BackupInterrupted extends Error {
  constructor(message: string, readonly directoryName: string, readonly completed: number, readonly total: number) { super(message); this.name = "BackupInterrupted"; }
}
export class RestoreInterrupted extends Error {
  constructor(message: string, readonly mapping: RestoreMap, readonly journalName: string) { super(message); this.name = "RestoreInterrupted"; }
}
class TransferApiError extends Error { constructor(message: string, readonly status: number, readonly code?: string) { super(message); } }
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "操作未完成。";
const isMissing = (error: unknown) => error instanceof DOMException && error.name === "NotFoundError";
const record = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("备份结构无效。"); return value as Record<string, unknown>; };
function validId(value: unknown): string { if (typeof value !== "string" || !ID.test(value)) throw new Error("备份中的标识无效。"); return value; }
function validName(value: unknown): string { if (typeof value !== "string" || !value.trim() || new TextEncoder().encode(value).length > FILE_LIMITS.nameBytes || /[\\/\u0000-\u001f\u007f]/.test(value)) throw new Error("备份中的文件名无效。"); return value; }
function validDate(value: unknown): string { if (typeof value !== "string" || value.length > 40 || !Number.isFinite(Date.parse(value))) throw new Error("备份中的时间无效。"); return value; }
function sizeValue(value: unknown, max: number): number { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) throw new Error("备份大小或数量超过当前服务限额。"); return value; }
function validScope(value: unknown): BackupScope {
  const item = record(value);
  if (item.environment !== "test" && item.environment !== "production") throw new Error("备份中的环境无效。");
  return { ...(item.tenantId === undefined ? {} : { tenantId: validId(item.tenantId) }), ...(item.tenantName === undefined ? {} : { tenantName: validWorkspaceName(item.tenantName) }), functionId: validId(item.functionId), functionName: validName(item.functionName), environment: item.environment };
}
function validWorkspaceName(value: unknown): string { if (typeof value !== "string" || !value.trim() || value.length > 100 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error("备份中的工作空间名称无效。"); return value; }
function tenantScope(scope: TenantBackupScope): TenantBackupScope { return { ...validScope(scope), tenantId: validId(scope.tenantId) }; }
export function validateBackupPath(path: unknown, oldFileId: string): string {
  validId(oldFileId);
  if (path !== oldFileId + ".bin") throw new Error("备份文件路径必须是对应文件 ID 的 .bin 文件，不能包含目录或外部路径。");
  return path;
}
export function validateBackupManifest(value: unknown): BrowserBackupManifest {
  const data = record(value);
  if (data.format !== BROWSER_BACKUP_FORMAT || data.complete !== true) throw new Error("此目录不是已完成的浏览器文件备份。文件清单或离线数据库备份不能通过此入口恢复。");
  const backupId = validId(data.backupId);
  if (!Array.isArray(data.files) || data.files.length > FILE_LIMITS.accountFiles) throw new Error("备份文件数量无效或超过 1000 个。");
  const ids = new Set<string>();
  const files = data.files.map((value): BackupFile => {
    const item = record(value); const oldFileId = validId(item.oldFileId);
    if (ids.has(oldFileId)) throw new Error("备份包含重复文件 ID。");
    ids.add(oldFileId);
    if (typeof item.sha256 !== "string" || !HASH.test(item.sha256)) throw new Error("备份中的 SHA-256 无效。");
    if (typeof item.contentType !== "string" || item.contentType.length > 100 || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(item.contentType)) throw new Error("备份中的内容类型无效。");
    return { oldFileId, name: validName(item.name), contentType: item.contentType, size: sizeValue(item.size, FILE_LIMITS.fileBytes), sha256: item.sha256,
      path: validateBackupPath(item.path, oldFileId), revision: validId(item.revision), createdAt: validDate(item.createdAt), updatedAt: validDate(item.updatedAt) };
  });
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (data.count !== files.length || sizeValue(data.totalBytes, FILE_LIMITS.accountBytes) !== totalBytes) throw new Error("备份的文件数量或总字节数与清单不一致。");
  return { format: BROWSER_BACKUP_FORMAT, backupId, complete: true, createdAt: validDate(data.createdAt), source: validScope(data.source), count: files.length,
    totalBytes, excludedPendingCount: sizeValue(data.excludedPendingCount, FILE_LIMITS.accountFiles), files };
}
export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (value) => value.toString(16).padStart(2, "0")).join("");
}
export async function restoreRequestId(backupId: string, oldFileId: string, target?: RestoreMap["target"]): Promise<string> {
  const identity = target ? JSON.stringify([target.origin, validId(target.tenantId), validId(target.functionId), target.environment, validId(backupId), validId(oldFileId)]) : validId(backupId) + ":" + validId(oldFileId);
  return "restore_" + await sha256(new TextEncoder().encode(identity));
}
export async function restoreJournalName(target: RestoreMap["target"]): Promise<string> {
  const checked = tenantScope(target);
  return "restore-" + (await sha256(new TextEncoder().encode(JSON.stringify([target.origin, checked.tenantId, checked.functionId, checked.environment])))).slice(0, 24) + ".json";
}
export function directoryAccessSupported(): boolean { return typeof window !== "undefined" && window.isSecureContext && typeof (window as PickerWindow).showDirectoryPicker === "function"; }
/** Invoke directly from a click handler, before any asynchronous work. */
export function pickBackupDirectory(): Promise<BackupDirectory> {
  if (!directoryAccessSupported()) return Promise.reject(new Error("当前浏览器不支持目录访问。请导出文件清单并逐个下载文件，或换用支持目录选择的浏览器。"));
  return (window as PickerWindow).showDirectoryPicker!({ mode: "readwrite", id: "cloudfn-files-backup" });
}
function checkAbort(signal: AbortSignal): void { if (signal.aborted) throw new DOMException("操作已停止。", "AbortError"); }
export function backupApiPath(scope: TenantBackupScope, suffix: string): string { const checked = tenantScope(scope); return "/api/tenants/" + encodeURIComponent(checked.tenantId) + "/functions/" + encodeURIComponent(checked.functionId) + "/files" + suffix + "?environment=" + checked.environment; }
const apiPath = backupApiPath;
function sameOriginPath(value: string): string { if (!value.startsWith("/") || value.startsWith("//") || /[\\\r\n]/.test(value)) throw new Error("服务返回的文件地址不是受保护的同源地址。"); return value; }
async function request<T>(path: string, init: RequestInit, signal: AbortSignal, read: (response: Response) => Promise<T>): Promise<T> {
  checkAbort(signal);
  const controller = new AbortController();
  const abort = () => controller.abort(); signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, FILE_LIMITS.uploadTimeoutMs + 20_000);
  try {
    const response = await fetch(sameOriginPath(path), { ...init, credentials: "same-origin", redirect: "error", signal: controller.signal });
    if (!response.ok) {
      let detail: { error?: { code?: string; message?: string } } = {};
      try { detail = await response.json() as typeof detail; } catch { /* A login proxy may return HTML. */ }
      throw new TransferApiError(response.status === 401 ? "登录已失效。重新登录后可从同一备份目录继续。" : detail.error?.message ?? "文件请求失败（" + response.status + "）。", response.status, detail.error?.code);
    }
    return await read(response);
  } catch (error) {
    if (controller.signal.aborted && !signal.aborted) throw new Error("等待文件服务超时，结果可能尚未确认。请保留备份目录后重试。");
    throw error;
  } finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
}
async function jsonRequest<T>(path: string, signal: AbortSignal, method = "GET", body?: unknown): Promise<T> {
  return request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }, signal, (response) => response.json() as Promise<T>);
}
async function readContent(path: string, size: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  sizeValue(size, FILE_LIMITS.fileBytes);
  return request(path, {}, signal, async (response) => {
    const advertised = response.headers.get("content-length");
    if (advertised !== null && Number(advertised) !== size) { await response.body?.cancel(); throw new Error("文件响应长度与清单不一致。"); }
    if (!response.body) { if (!size) return new Uint8Array(0); throw new Error("文件内容缺失。"); }
    const result = new Uint8Array(size); let offset = 0; const reader = response.body.getReader();
    try {
      while (true) {
        checkAbort(signal); const chunk = await reader.read(); if (chunk.done) break;
        if (offset + chunk.value.length > size) throw new Error("文件内容超过清单声明的大小。");
        result.set(chunk.value, offset); offset += chunk.value.length;
      }
      if (offset !== size) throw new Error("文件下载不完整。");
      return result;
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
  });
}
async function writeFile(directory: BackupDirectory, name: string, data: string | Uint8Array<ArrayBuffer>, signal?: AbortSignal): Promise<void> {
  if (signal) checkAbort(signal);
  const stream = await (await directory.getFileHandle(name, { create: true })).createWritable();
  try { await stream.write(data); if (signal) checkAbort(signal); await stream.close(); }
  catch (error) { await stream.abort().catch(() => {}); throw error; }
}
async function writeJSON(directory: BackupDirectory, name: string, value: unknown, signal?: AbortSignal): Promise<void> { await writeFile(directory, name, JSON.stringify(value, null, 2) + "\n", signal); }
async function readJSON(directory: BackupDirectory, name: string): Promise<unknown> {
  const file = await (await directory.getFileHandle(name)).getFile();
  if (file.size > MAX_MANIFEST_BYTES) throw new Error("备份清单或恢复记录超过 2 MiB。");
  return JSON.parse(await file.text()) as unknown;
}
async function getExport(scope: TenantBackupScope, signal: AbortSignal): Promise<ExportManifest> {
  const data = await jsonRequest<ExportManifest>(apiPath(scope, "/export"), signal);
  if (data.format !== "cloudfn-files-manifest-v1" || (data.tenantId !== undefined && data.tenantId !== scope.tenantId) || data.functionId !== scope.functionId || data.environment !== scope.environment || !Array.isArray(data.items) || data.items.length > FILE_LIMITS.accountFiles) throw new Error("服务返回的文件清单与当前空间不一致。");
  return data;
}
function contentPath(scope: TenantBackupScope, file: FileMetadata): string {
  if (file.status !== "ready" || !file.downloadPath) throw new Error("文件尚不可下载。");
  const expected = apiPath(scope, "/" + encodeURIComponent(validId(file.id)) + "/content");
  if (file.downloadPath !== expected) throw new Error("文件下载地址与当前函数、环境不一致。");
  return sameOriginPath(file.downloadPath);
}
export function revisionSnapshot(files: Pick<FileMetadata, "id" | "revision">[]): string {
  return JSON.stringify(files.map((file) => [validId(file.id), validId(file.revision)]).sort((a, b) => a[0].localeCompare(b[0])));
}
export async function backupToDirectory(parent: BackupDirectory, scope: TenantBackupScope, signal: AbortSignal, progress: (value: TransferProgress) => void): Promise<{ manifest: BrowserBackupManifest; directoryName: string }> {
  progress({ phase: "读取完整文件清单", completed: 0, total: 0 });
  const source = await getExport(scope, signal); const ready = source.items.filter((file) => file.status === "ready");
  const backupId = crypto.randomUUID(); const createdAt = new Date().toISOString();
  const directoryName = "cloudfn-files-" + scope.environment + "-" + createdAt.replace(/[:.]/g, "-") + "-" + backupId;
  checkAbort(signal);
  const directory = await parent.getDirectoryHandle(directoryName, { create: true });
  let completed = 0;
  try {
    for await (const _entry of directory.keys()) throw new Error("新备份目录已存在且非空，请重新选择目录。");
    await writeJSON(directory, INCOMPLETE_NAME, { backupId, createdAt, complete: false, message: "仅在所有文件校验和清单复核完成后，才会移除此标记。" });
    await writeJSON(directory, "source-manifest.json", source, signal);
    const files: BackupFile[] = [];
    for (const file of ready) {
      checkAbort(signal); progress({ phase: "下载并校验文件", completed, total: ready.length, name: file.name, directoryName });
      const bytes = await readContent(contentPath(scope, file), file.size, signal);
      const entry: BackupFile = { oldFileId: file.id, name: file.name, contentType: file.contentType, size: file.size, sha256: await sha256(bytes),
        path: file.id + ".bin", revision: file.revision, createdAt: file.createdAt, updatedAt: file.updatedAt };
      await writeFile(directory, validateBackupPath(entry.path, entry.oldFileId), bytes, signal);
      files.push(entry); completed++;
    }
    progress({ phase: "复核文件清单与修订", completed, total: ready.length, directoryName });
    const after = await getExport(scope, signal);
    if (revisionSnapshot(ready) !== revisionSnapshot(after.items.filter((file) => file.status === "ready"))) throw new Error("备份期间文件清单或修订发生变化。此次备份保留为不完整，请在文件稳定后重新备份。");
    const manifest = validateBackupManifest({ format: BROWSER_BACKUP_FORMAT, backupId, complete: true, createdAt, source: scope, files,
      count: files.length, totalBytes: files.reduce((sum, file) => sum + file.size, 0), excludedPendingCount: source.items.length - ready.length });
    await writeJSON(directory, MANIFEST_NAME, manifest, signal);
    checkAbort(signal); await directory.removeEntry(INCOMPLETE_NAME);
    return { manifest, directoryName };
  } catch (error) { throw new BackupInterrupted(errorMessage(error), directoryName, completed, ready.length); }
}
async function readBackupFile(directory: BackupDirectory, entry: BackupFile, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  checkAbort(signal);
  const file = await (await directory.getFileHandle(validateBackupPath(entry.path, entry.oldFileId))).getFile();
  if (file.size !== entry.size || file.size > FILE_LIMITS.fileBytes) throw new Error("文件「" + entry.name + "」的大小与备份清单不一致。");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (await sha256(bytes) !== entry.sha256) throw new Error("文件「" + entry.name + "」的 SHA-256 校验失败。");
  checkAbort(signal); return bytes;
}
export async function verifyBackupDirectory(directory: BackupDirectory, signal: AbortSignal, progress: (value: TransferProgress) => void): Promise<BrowserBackupManifest> {
  try { await directory.getFileHandle(INCOMPLETE_NAME); throw new Error("此备份含 INCOMPLETE.json，属于未完成的备份，不能恢复。"); }
  catch (error) { if (!isMissing(error)) throw error; }
  const manifest = validateBackupManifest(await readJSON(directory, MANIFEST_NAME));
  for (let i = 0; i < manifest.files.length; i++) {
    progress({ phase: "校验本机备份文件", completed: i, total: manifest.count, name: manifest.files[i].name, directoryName: directory.name });
    await readBackupFile(directory, manifest.files[i], signal);
  }
  checkAbort(signal);
  return manifest;
}
export function validateRestoreMap(value: unknown, manifest: BrowserBackupManifest, target: RestoreMap["target"]): RestoreMap {
  const data = record(value); const savedTarget = record(data.target);
  if (data.format !== RESTORE_MAP_FORMAT || data.backupId !== manifest.backupId || savedTarget.origin !== target.origin || savedTarget.tenantId !== target.tenantId || savedTarget.functionId !== target.functionId || savedTarget.environment !== target.environment || !Array.isArray(data.entries) || data.entries.length > manifest.count) throw new Error("已有恢复记录与备份或目标空间不一致，请保留记录并人工核对。");
  const ids = new Set<string>();
  const entries = data.entries.map((value): RestoreEntry => {
    const item = record(value); const original = manifest.files.find((file) => file.oldFileId === item.oldFileId);
    if (!original || ids.has(original.oldFileId) || item.sha256 !== original.sha256 || item.name !== original.name || !["pending", "ready", "uncertain", "cancelled", "failed"].includes(String(item.status))) throw new Error("已有恢复记录的文件信息无效。");
    ids.add(original.oldFileId);
    return { oldFileId: original.oldFileId, name: original.name, sha256: original.sha256, requestId: validId(item.requestId), status: item.status as RestoreEntry["status"],
      ...(item.newFileId === undefined ? {} : { newFileId: validId(item.newFileId) }), ...(item.uploadId === undefined ? {} : { uploadId: validId(item.uploadId) }) };
  });
  return { format: RESTORE_MAP_FORMAT, backupId: manifest.backupId, source: manifest.source, target, complete: false, updatedAt: new Date().toISOString(), entries };
}
async function delay(ms: number, signal: AbortSignal): Promise<void> {
  checkAbort(signal); if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new DOMException("操作已停止。", "AbortError")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}
export async function restoreFromDirectory(directory: BackupDirectory, manifest: BrowserBackupManifest, scope: TenantBackupScope, options: {
  signal: AbortSignal; allowNewAttempts: boolean; progress: (value: TransferProgress) => void; onMapping: (mapping: RestoreMap, journalName: string) => void;
}): Promise<{ mapping: RestoreMap; journalName: string }> {
  manifest = validateBackupManifest(manifest);
  const { signal, progress } = options;
  const target = { ...tenantScope(scope), origin: window.location.origin };
  const journalName = await restoreJournalName(target);
  let mapping: RestoreMap = { format: RESTORE_MAP_FORMAT, backupId: manifest.backupId, source: manifest.source, target, complete: false, updatedAt: new Date().toISOString(), entries: [] };
  let activeSession: Session | null = null; let activeEntry: RestoreEntry | null = null; let nextInitAt = 0; let uploadingCurrentFile = false;
  const save = async () => { mapping.updatedAt = new Date().toISOString(); options.onMapping(structuredClone(mapping), journalName); await writeJSON(directory, journalName, mapping); };
  // Reject a foreign or damaged journal before writing any local or remote state.
  try { mapping = validateRestoreMap(await readJSON(directory, journalName), manifest, target); } catch (error) { if (!isMissing(error)) throw error; }
  for (const entry of mapping.entries) {
    const base = await restoreRequestId(manifest.backupId, entry.oldFileId, target);
    if (entry.requestId !== base && !(entry.requestId.startsWith(base + "_") && /^[a-f0-9]{32}$/.test(entry.requestId.slice(base.length + 1)))) throw new Error("恢复记录中的重试标识无效。");
  }
  try {
    await save();
    for (let index = 0; index < manifest.files.length; index++) {
      const original = manifest.files[index]; checkAbort(signal); activeSession = null; uploadingCurrentFile = false;
      progress({ phase: "复核并恢复文件", completed: index, total: manifest.count, name: original.name, directoryName: directory.name });
      const bytes = await readBackupFile(directory, original, signal);
      let entry = mapping.entries.find((item) => item.oldFileId === original.oldFileId);
      if (!entry) { entry = { oldFileId: original.oldFileId, name: original.name, sha256: original.sha256, requestId: await restoreRequestId(manifest.backupId, original.oldFileId, target), status: "pending" }; mapping.entries.push(entry); }
      activeEntry = entry; entry.status = "pending";
      await save(); // Persist the stable request ID before the first network mutation.
      const initialize = async () => {
        if (nextInitAt > Date.now()) { progress({ phase: "等待上传额度", completed: index, total: manifest.count, name: original.name, directoryName: directory.name }); await delay(nextInitAt - Date.now(), signal); }
        nextInitAt = Date.now() + Math.ceil(60_000 / FILE_LIMITS.uploadsPerMinute) + 50;
        return jsonRequest<Session>(apiPath(scope, "/uploads"), signal, "POST", { name: original.name, size: original.size, contentType: original.contentType, requestId: entry!.requestId });
      };
      let session = await initialize(); activeSession = session;
      if (session.status === "deleted" || session.status === "failed") {
        entry.status = session.status === "deleted" ? "cancelled" : "failed"; await save();
        if (!options.allowNewAttempts) throw new Error("文件「" + original.name + "」的原恢复会话已取消或失败。先检查并清理目标空间，再重新选择此目录，明确勾选允许新尝试。尚未确认结果的会话不能跳过。");
        entry.requestId = await restoreRequestId(manifest.backupId, original.oldFileId, target) + "_" + crypto.randomUUID().replace(/-/g, "");
        entry.status = "pending"; delete entry.newFileId; delete entry.uploadId; await save();
        session = await initialize(); activeSession = session;
      }
      entry.uploadId = validId(session.uploadId); await save();
      let file = session.file;
      if (session.status === "pending") {
        uploadingCurrentFile = true;
        progress({ phase: "上传并等待文件保存", completed: index, total: manifest.count, name: original.name, directoryName: directory.name });
        try {
          const expectedURL = apiPath(scope, "/uploads/" + encodeURIComponent(session.uploadId) + "/content");
          if (session.uploadUrl !== expectedURL) throw new Error("上传地址与当前恢复目标不一致。");
          const result = await request<{ file: FileMetadata }>(session.uploadUrl, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: bytes }, signal, (response) => response.json() as Promise<{ file: FileMetadata }>);
          file = result.file;
        } catch (error) {
          if (signal.aborted) throw error;
          // A lost PUT response is resolved against its original session, never by a second PUT.
          const recovered = await jsonRequest<Session>(apiPath(scope, "/uploads/" + encodeURIComponent(session.uploadId)), signal);
          if (recovered.status !== "ready" || !recovered.file) throw new Error("文件「" + original.name + "」的上传结果尚未确认（" + recovered.status + "）。已保存恢复记录，请检查并清理后从同一目录继续。");
          file = recovered.file;
        }
      } else if (session.status !== "ready") {
        throw new Error("文件「" + original.name + "」的原会话仍在处理（" + session.status + "）。请检查目标空间，确认后从同一目录继续；不会创建重复上传。");
      }
      if (!file || file.status !== "ready" || file.size !== original.size) throw new Error("服务未确认恢复后的文件完整可用。");
      progress({ phase: "校验目标文件内容", completed: index, total: manifest.count, name: original.name, directoryName: directory.name });
      if (await sha256(await readContent(contentPath(scope, file), original.size, signal)) !== original.sha256) throw new Error("目标文件的 SHA-256 与备份不一致，请保留记录并检查此文件。");
      entry.status = "ready"; entry.newFileId = file.id; activeSession = null; uploadingCurrentFile = false; await save();
    }
    checkAbort(signal); mapping.complete = true; await save(); return { mapping, journalName };
  } catch (error) {
    mapping.complete = false;
    if (activeEntry?.status === "pending") activeEntry.status = "uncertain";
    if (signal.aborted && activeSession && uploadingCurrentFile && activeEntry?.status !== "ready") {
      try {
        const result = await jsonRequest<{ deleted: boolean }>(apiPath(scope, "/uploads/" + encodeURIComponent(activeSession.uploadId)), new AbortController().signal, "DELETE");
        if (activeEntry) activeEntry.status = result.deleted ? "cancelled" : "uncertain";
      } catch { /* The journal retains the original request ID for safe recovery. */ }
    }
    let message = errorMessage(error);
    try { await save(); } catch { message += " 恢复记录未能写回目录，请立即下载当前 ID 映射。"; }
    throw new RestoreInterrupted(message, structuredClone(mapping), journalName);
  }
}
