"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ArrowDownToLine, ArrowLeft, ArrowRight, ArrowUpFromLine, Braces, Check, CheckCircle2, ChevronDown, Copy, File, FileImage, Files, FolderOpen, HardDrive, Loader2, LockKeyhole, Plus, RefreshCw, Save, Search, ShieldCheck, Trash2, TriangleAlert, UploadCloud, X } from "lucide-react";
import { FILE_LIMITS, type FileMetadata, type FileStats, type FileStatus, type UploadSession } from "@cloudfn/contracts";
import type { StorageConfirmation, StorageNavigationGuard } from "./storage-panel";
import { BackupInterrupted, RestoreInterrupted, backupToDirectory, directoryAccessSupported, pickBackupDirectory, restoreFromDirectory, verifyBackupDirectory, type BackupDirectory, type TenantBackupScope, type BrowserBackupManifest, type RestoreMap, type TransferProgress } from "./file-backup";

type Environment = "test" | "production";
type Limits = { [K in keyof typeof FILE_LIMITS]: number };
interface Scope { tenantId: string; functionId: string; environment: Environment }
interface FileFunction { id: string; name: string }
interface Listing { items: FileMetadata[]; nextCursor: string | null; stats: FileStats; account: FileStats; limits: Limits; environment: Environment; uploadsEnabled?: boolean }
type QueueStatus = "queued" | "starting" | "uploading" | "verifying" | "checking" | "ready" | "error" | "uncertain" | "cancelling" | "cancelled";
interface UploadTask {
  id: string; source: globalThis.File; scope: Scope; functionName: string; requestId: string;
  status: QueueStatus; progress: number; session?: UploadSession; file?: FileMetadata;
  error: string; cancelRequested: boolean; initializationAttempted?: boolean;
}
interface FileTransfer extends TransferProgress { kind: "backup" | "verify" | "restore"; status: "running" | "review" | "complete" | "partial" | "error" | "cancelled"; message: string }
interface Props {
  tenantId: string; tenantName: string; allowProduction: boolean;
  functions: FileFunction[]; loading: boolean; initialFunctionId: string | null; enabled?: boolean;
  navigationGuardRef: RefObject<StorageNavigationGuard | null>;
  onConfirm: (confirmation: StorageConfirmation) => void;
  onNotice: (text: string, error?: boolean) => void;
  onCreateFunction: () => void;
}
const ACTIVE = new Set<QueueStatus>(["queued", "starting", "uploading", "verifying", "checking", "cancelling"]);
const STATUS: Record<FileStatus, string> = { pending: "等待上传", uploading: "上传中", ready: "可使用", reconciling: "待核对", deleting: "待清理" };
const QUEUE_STATUS: Record<QueueStatus, string> = { queued: "等待开始", starting: "准备上传", uploading: "正在上传", verifying: "校验并保存", checking: "检查上传结果", ready: "上传完成", error: "未完成", uncertain: "需要检查", cancelling: "正在取消", cancelled: "已取消" };
const utf8Bytes = (value: string) => new TextEncoder().encode(value).length;
function bytes(value: number) { return value < 1024 ? value.toLocaleString() + " B" : value < 1048576 ? (value / 1024).toLocaleString("zh-CN", { maximumFractionDigits: 1 }) + " KiB" : value < 1073741824 ? (value / 1048576).toLocaleString("zh-CN", { maximumFractionDigits: 1 }) + " MiB" : (value / 1073741824).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " GiB"; }
function time(value: string) { return Number.isNaN(new Date(value).getTime()) ? "—" : new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value)); }
function sameScope(a: Scope, b: Scope) { return a.tenantId === b.tenantId && a.functionId === b.functionId && a.environment === b.environment; }
function safePath(path: string | undefined, expected: string) { return path === expected ? path : undefined; }
function filePath(scope: Scope, suffix = "", params: Record<string, string> = {}) { return "/api/tenants/" + encodeURIComponent(scope.tenantId) + "/functions/" + encodeURIComponent(scope.functionId) + "/files" + suffix + "?" + new URLSearchParams({ environment: scope.environment, ...params }); }
function messageOf(error: unknown) { return error instanceof Error ? error.message : "请求未完成，请稍后重试。"; }
class FileApiError extends Error { constructor(message: string, readonly status: number, readonly code?: string) { super(message); } }
function parseResponse(text: string, status: number) {
  let data: { error?: string | { message?: string; code?: string }; code?: string };
  try { data = text ? JSON.parse(text) : {}; } catch { throw new FileApiError(status === 401 || status === 403 ? "登录状态已失效，请刷新页面重新登录。" : "服务返回了无法读取的响应，请检查上传状态后重试。", status); }
  if (status < 200 || status >= 300) throw new FileApiError(status === 401 ? "登录状态已失效，请刷新页面重新登录。" : typeof data.error === "string" ? data.error : data.error?.message ?? "请求失败（" + status + "）", status, typeof data.error === "object" ? data.error?.code : data.code);
  return data;
}
async function fileApi<T>(path: string, options?: RequestInit): Promise<T> {
  const controller = options?.signal ? null : new AbortController();
  const timer = controller ? window.setTimeout(() => controller.abort(), 20_000) : undefined;
  try {
    const response = await fetch(path, { credentials: "same-origin", ...options, signal: options?.signal ?? controller?.signal, headers: { ...(options?.body ? { "content-type": "application/json" } : {}), ...options?.headers } });
    return parseResponse(await response.text(), response.status) as T;
  } catch (error) {
    if (controller?.signal.aborted) throw new FileApiError("等待服务响应超时，操作可能已完成。请刷新或检查原上传状态。", 0, "REQUEST_TIMEOUT");
    throw error;
  } finally { if (timer !== undefined) window.clearTimeout(timer); }
}
function Spinner({ size = 16 }: { size?: number }) { return <Loader2 size={size} className="spin" aria-hidden="true" />; }
function FileBadge({ status }: { status: FileStatus }) { return <span className={"file-status " + status}>{status === "ready" ? <CheckCircle2 size={12} /> : status === "uploading" ? <Loader2 size={12} className="spin" /> : status === "pending" ? <UploadCloud size={12} /> : <TriangleAlert size={12} />}{STATUS[status]}</span>; }

export default function FilesPanel({ tenantId, tenantName, allowProduction, functions, loading, initialFunctionId, enabled, navigationGuardRef, onConfirm, onNotice, onCreateFunction }: Props) {
  const [chosenScope, setChosenScope] = useState<Scope | null>(null);
  const scope = useMemo(() => chosenScope ?? { tenantId, functionId: functions.find((fn) => fn.id === initialFunctionId)?.id ?? functions[0]?.id ?? "", environment: "test" as Environment }, [chosenScope, tenantId, functions, initialFunctionId]);
  const scopeRef = useRef(scope);
  useEffect(() => { scopeRef.current = scope; }, [scope]);
  const [prefixInput, setPrefixInput] = useState("");
  const [query, setQuery] = useState({ prefix: "", status: "ready", cursors: [""] });
  const [refresh, setRefresh] = useState(0);
  const [listResult, setListResult] = useState<{ key: string; data: Listing | null; error: string; code?: string } | null>(null);
  const [detail, setDetail] = useState<FileMetadata | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [name, setName] = useState("");
  const [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState<FileMetadata | null>(null);
  const [latestLoading, setLatestLoading] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [queue, setQueue] = useState<UploadTask[]>([]);
  const [directorySupported, setDirectorySupported] = useState(false);
  const [transfer, setTransfer] = useState<FileTransfer | null>(null);
  const [restorePlan, setRestorePlan] = useState<{ manifest: BrowserBackupManifest; scope: TenantBackupScope; directoryName: string } | null>(null);
  const [allowNewAttempts, setAllowNewAttempts] = useState(false);
  const [restoreMapping, setRestoreMapping] = useState<{ value: RestoreMap; name: string } | null>(null);
  const restoreDirectory = useRef<BackupDirectory | null>(null);
  const transferAbort = useRef<AbortController | null>(null);
  const queueRef = useRef<UploadTask[]>([]);
  const [pump, setPump] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const mutation = useRef(false);
  const epoch = useRef(0);
  const detailSerial = useRef(0);
  const detailAbort = useRef<AbortController | null>(null);
  const running = useRef(new Set<string>());
  const xhrs = useRef(new Map<string, XMLHttpRequest>());
  const activeChecks = useRef(new Set<string>());
  const cursor = query.cursors.at(-1) ?? "";
  const requestKey = JSON.stringify([scope.tenantId, scope.functionId, scope.environment, query.prefix, query.status, cursor, refresh]);
  const listing = listResult?.key === requestKey ? listResult.data : null;
  const listError = listResult?.key === requestKey ? listResult.error : "";
  const listLoading = !!scope.functionId && listResult?.key !== requestKey;
  const limits: Limits = { ...FILE_LIMITS, ...listing?.limits };
  const unavailable = enabled === false || (listResult?.key === requestKey && listResult.code === "FILE_STORAGE_UNAVAILABLE");
  const uploadsPaused = listing?.uploadsEnabled === false;
  const uploadDisabled = unavailable || uploadsPaused;
  const selectedFunction = functions.find((fn) => fn.id === scope.functionId);
  const dirty = !!detail && name !== detail.name;
  const hasActive = queue.some((task) => ACTIVE.has(task.status));
  const totalReady = queue.filter((task) => task.status === "ready").length;

  const updateQueue = useCallback((transform: (items: UploadTask[]) => UploadTask[]) => {
    queueRef.current = transform(queueRef.current);
    if (alive.current) setQueue(queueRef.current);
  }, []);
  const patchTask = useCallback((id: string, patch: Partial<UploadTask>) => updateQueue((items) => items.map((item) => item.id === id ? { ...item, ...patch } : item)), [updateQueue]);
  function currentTask(id: string) { return queueRef.current.find((item) => item.id === id); }
  function refreshFor(taskScope: Scope) { if (alive.current && sameScope(taskScope, scopeRef.current)) setRefresh((value) => value + 1); }
  const clearDetail = useCallback(() => { detailSerial.current++; detailAbort.current?.abort(); setDetail(null); setName(""); setDetailLoading(false); setDetailError(""); setConflict(false); setLatest(null); setLatestLoading(false); setPreviewError(false); }, []);
  const guard = useCallback((action: () => void, leaving = false) => {
    if (mutation.current) { onNotice("操作正在完成，请稍等。", true); return; }
    if (leaving && queueRef.current.some((task) => ACTIVE.has(task.status))) { onNotice("上传队列仍在处理。请等待完成或取消队列后再离开。", true); return; }
    if (!dirty) { action(); return; }
    onConfirm({ title: "还有未保存的文件名称", message: "继续后，本次名称编辑会被丢弃。文件内容不会变化。", label: "丢弃编辑并继续", action: () => { clearDetail(); action(); } });
  }, [dirty, clearDetail, onNotice, onConfirm]);
  useEffect(() => {
    const handler = (action: () => void) => guard(action, true);
    navigationGuardRef.current = handler;
    return () => { if (navigationGuardRef.current === handler) navigationGuardRef.current = null; };
  }, [guard, navigationGuardRef]);
  useEffect(() => {
    alive.current = true;
    setDirectorySupported(directoryAccessSupported());
    return () => { alive.current = false; epoch.current++; detailAbort.current?.abort(); transferAbort.current?.abort(); for (const xhr of xhrs.current.values()) xhr.abort(); };
  }, []);
  useEffect(() => {
    if (!hasActive && !dirty && !busy) return;
    const handler = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [hasActive, dirty, busy]);
  useEffect(() => {
    if (!scope.functionId) return;
    const controller = new AbortController();
    void fileApi<Listing>(filePath(scope, "", { prefix: query.prefix, status: query.status, ...(cursor ? { cursor } : {}), limit: String(FILE_LIMITS.defaultListLimit) }), { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted && alive.current) setListResult({ key: requestKey, data, error: "" }); })
      .catch((error) => { if (!controller.signal.aborted && alive.current) setListResult({ key: requestKey, data: null, error: messageOf(error), code: error instanceof FileApiError ? error.code : undefined }); });
    return () => controller.abort();
  }, [scope, query.prefix, query.status, cursor, requestKey]);

  async function cancelSession(task: UploadTask) {
    if (!task.session) return;
    const result = await fileApi<{ deleted: boolean; pending?: boolean }>(filePath(task.scope, "/uploads/" + encodeURIComponent(task.session.uploadId)), { method: "DELETE" });
    patchTask(task.id, result.deleted ? { status: "cancelled", error: "" } : { status: "uncertain", error: "取消请求已记录，文件仍在核对或清理中。可稍后检查状态，或在原环境执行“检查并清理”。" });
    refreshFor(task.scope);
  }
  async function initialize(task: UploadTask) {
    patchTask(task.id, { initializationAttempted: true });
    const session = await fileApi<UploadSession>(filePath(task.scope, "/uploads"), { method: "POST", body: JSON.stringify({ name: task.source.name, size: task.source.size, contentType: task.source.type || "application/octet-stream", requestId: task.requestId }) });
    patchTask(task.id, { session });
    return session;
  }
  async function inspectTask(id: string, allowResume = false) {
    const task = currentTask(id);
    if (!task || running.current.has(id) || activeChecks.current.has(id)) return;
    activeChecks.current.add(id); patchTask(id, { status: "checking", error: "" });
    try {
      const session = task.session ?? await initialize(task);
      const result = await fileApi<UploadSession>(filePath(task.scope, "/uploads/" + encodeURIComponent(session.uploadId)));
      patchTask(id, { session: result });
      if (result.status === "ready" && result.file) {
        if (currentTask(id)?.cancelRequested) await cancelSession({ ...task, session: result });
        else patchTask(id, { status: "ready", file: result.file, progress: 100, error: "" });
      } else if (result.status === "deleted" || result.status === "failed") {
        if (allowResume && !currentTask(id)?.cancelRequested) patchTask(id, { requestId: crypto.randomUUID(), session: undefined, initializationAttempted: false, status: "queued", progress: 0, error: "", cancelRequested: false });
        else patchTask(id, { status: currentTask(id)?.cancelRequested || result.status === "deleted" ? "cancelled" : "error", error: currentTask(id)?.cancelRequested ? "" : result.error?.message ?? (result.status === "failed" ? "上传失败。确认清理后可以重新上传。" : "") });
      } else if (result.status === "pending" && allowResume && !currentTask(id)?.cancelRequested) {
        patchTask(id, { status: "queued", error: "" });
      } else if (currentTask(id)?.cancelRequested) {
        await cancelSession({ ...task, session: result });
      } else {
        patchTask(id, { status: "uncertain", error: result.error?.message ?? (result.status === "pending" ? "文件尚未发送。点击“检查并重试”继续原会话。" : "服务端状态：" + STATUS[result.status as FileStatus] + "。请稍后检查，必要时在原环境执行修复。") });
      }
      refreshFor(task.scope);
    } catch (error) {
      if (error instanceof FileApiError && error.status === 404 && task.session) {
        if (allowResume && !currentTask(id)?.cancelRequested) patchTask(id, { requestId: crypto.randomUUID(), session: undefined, initializationAttempted: false, status: "queued", progress: 0, error: "" });
        else patchTask(id, { status: "cancelled", error: "原上传会话已不存在。" });
      } else patchTask(id, { status: "uncertain", error: messageOf(error) });
    } finally {
      activeChecks.current.delete(id);
      if (alive.current) setPump((value) => value + 1);
    }
  }
  function uploadBytes(task: UploadTask, session: UploadSession) {
    return new Promise<FileMetadata>((resolve, reject) => {
      const url = safePath(session.uploadUrl, filePath(task.scope, "/uploads/" + encodeURIComponent(session.uploadId) + "/content"));
      if (!url) { reject(new Error("服务返回了无效的上传地址。")); return; }
      const xhr = new XMLHttpRequest();
      xhrs.current.set(task.id, xhr);
      xhr.open("PUT", url);
      xhr.withCredentials = true;
      xhr.timeout = limits.uploadTimeoutMs + 15_000;
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.upload.onprogress = (event) => {
        if (currentTask(task.id)?.cancelRequested) return;
        const progress = Math.min(100, Math.round(event.loaded / Math.max(1, task.source.size) * 100));
        patchTask(task.id, { progress, status: progress >= 100 ? "verifying" : "uploading" });
      };
      xhr.upload.onload = () => { if (!currentTask(task.id)?.cancelRequested) patchTask(task.id, { progress: 100, status: "verifying" }); };
      xhr.onload = () => {
        try {
          const response = parseResponse(xhr.responseText, xhr.status) as { file?: FileMetadata };
          if (!response.file || response.file.status !== "ready") throw new Error("服务尚未确认文件可用，请检查上传状态。");
          resolve(response.file);
        } catch (error) { reject(error); }
      };
      xhr.onerror = () => reject(new Error("网络中断，上传结果尚不明确。请先检查状态。"));
      xhr.ontimeout = () => reject(new Error("等待上传结果超时。文件可能已经保存，请先检查状态。"));
      xhr.onabort = () => reject(new Error("上传已中止，正在确认服务端状态。"));
      xhr.send(task.source);
    });
  }
  async function runTask(id: string) {
    const initial = currentTask(id);
    if (!initial) return;
    patchTask(id, { status: "starting", error: "" });
    try {
      const session = initial.session ?? await initialize(initial);
      if (!alive.current) return;
      const task = currentTask(id)!;
      if (task.cancelRequested) { await cancelSession({ ...task, session }); return; }
      if (session.status === "ready" && session.file) { patchTask(id, { status: "ready", file: session.file, progress: 100 }); refreshFor(task.scope); return; }
      if (session.status !== "pending") { patchTask(id, { status: "uncertain", error: "原上传会话仍需核对。请检查状态后再操作。" }); return; }
      patchTask(id, { status: "uploading" });
      const file = await uploadBytes(task, session);
      if (!alive.current) return;
      if (currentTask(id)?.cancelRequested) await cancelSession({ ...task, session });
      else patchTask(id, { status: "ready", progress: 100, file, error: "" });
      refreshFor(task.scope);
    } catch (error) {
      if (!alive.current) return;
      const task = currentTask(id);
      if (task?.cancelRequested && task.session) {
        try { await cancelSession(task); } catch (cancelError) { patchTask(id, { status: "uncertain", error: "取消结果尚未确认：" + messageOf(cancelError) }); }
      } else {
        patchTask(id, { status: task?.session || task?.cancelRequested ? "uncertain" : "error", error: task?.cancelRequested ? "取消结果尚未确认。请检查原上传状态：" + messageOf(error) : messageOf(error) });
      }
    } finally {
      xhrs.current.delete(id); running.current.delete(id);
      if (alive.current) setPump((value) => value + 1);
    }
  }
  useEffect(() => {
    if (!alive.current || mutation.current) return;
    const waiting = queueRef.current.filter((task) => task.status === "queued");
    for (const task of waiting) {
      if (running.current.size >= FILE_LIMITS.activeUploads) break;
      if (running.current.has(task.id) || activeChecks.current.has(task.id)) continue;
      running.current.add(task.id);
      void runTask(task.id);
    }
  // The task scope and source file are immutable; refs arbitrate concurrent jobs.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue, pump, busy]);

  function addFiles(files: globalThis.File[]) {
    if (!scope.functionId || uploadDisabled || mutation.current || !files.length) return;
    const taskScope = { ...scope };
    const accepted: globalThis.File[] = [];
    const problems: string[] = [];
    for (const file of files) {
      if (file.size > limits.fileBytes) { problems.push(file.name + " 超过 " + bytes(limits.fileBytes)); continue; }
      if (!file.name.trim() || utf8Bytes(file.name) > limits.nameBytes) { problems.push(file.name + " 的文件名超过限制或为空"); continue; }
      if (queueRef.current.length + accepted.length >= 50) { problems.push("当前页面最多保留 50 个队列项，请先清除已完成项目"); break; }
      accepted.push(file);
    }
    if (problems.length) onNotice(problems.slice(0, 3).join("；"), true);
    if (!accepted.length) return;
    const enqueue = () => {
      updateQueue((items) => [...items, ...accepted.map((source) => ({ id: crypto.randomUUID(), source, scope: taskScope, functionName: functions.find((fn) => fn.id === taskScope.functionId)?.name ?? taskScope.functionId, requestId: crypto.randomUUID(), status: "queued" as const, progress: 0, error: "", cancelRequested: false }))]);
    };
    if (taskScope.environment === "production") onConfirm({ title: "上传到生产环境？", message: "将向函数「" + selectedFunction?.name + "」的生产环境上传 " + accepted.length + " 个文件。已发布函数可以读取这些文件的信息。", label: "确认上传生产文件", action: enqueue });
    else enqueue();
  }
  async function cancelTask(id: string) {
    const task = currentTask(id);
    if (!task || ["ready", "cancelled"].includes(task.status)) return;
    const needsRecovery = task.session || task.initializationAttempted || running.current.has(id) || activeChecks.current.has(id);
    patchTask(id, { cancelRequested: true, status: needsRecovery ? "cancelling" : "cancelled" });
    xhrs.current.get(id)?.abort();
    if (task.session && !running.current.has(id)) {
      try { await cancelSession(task); } catch (error) { patchTask(id, { status: "uncertain", error: messageOf(error) }); }
    } else if (task.initializationAttempted && !running.current.has(id) && !activeChecks.current.has(id)) {
      await inspectTask(id);
    }
  }
  function changeScope(next: Scope) {
    if (next.tenantId !== tenantId || (next.environment === "production" && !allowProduction)) return;
    guard(() => { epoch.current++; clearDetail(); setChosenScope(next); setPrefixInput(""); setQuery({ prefix: "", status: "ready", cursors: [""] }); });
  }
  function changeQuery(prefix: string, status: string, cursors: string[]) {
    guard(() => { clearDetail(); setQuery({ prefix, status, cursors }); });
  }
  async function loadFile(id: string) {
    const serial = ++detailSerial.current;
    const currentEpoch = epoch.current;
    detailAbort.current?.abort();
    const controller = new AbortController(); detailAbort.current = controller;
    setDetailLoading(true); setDetailError(""); setConflict(false); setLatest(null); setLatestLoading(false); setPreviewError(false);
    try {
      const result = await fileApi<{ file: FileMetadata }>(filePath(scope, "/" + encodeURIComponent(id)), { signal: controller.signal });
      if (controller.signal.aborted || !alive.current || serial !== detailSerial.current || currentEpoch !== epoch.current) return;
      setDetail(result.file); setName(result.file.name);
    } catch (error) {
      if (!controller.signal.aborted && alive.current && serial === detailSerial.current && currentEpoch === epoch.current) setDetailError(messageOf(error));
    } finally {
      if (!controller.signal.aborted && alive.current && serial === detailSerial.current && currentEpoch === epoch.current) setDetailLoading(false);
    }
  }
  function openFile(file: FileMetadata) { guard(() => { setDetail(file); setName(file.name); void loadFile(file.id); }); }
  async function copyId(file: FileMetadata) { try { await navigator.clipboard.writeText(file.id); onNotice("文件 ID 已复制。可在同一函数、同一环境中引用。"); } catch { onNotice("浏览器未允许复制，请在详情中选中 ID 手动复制。", true); } }
  function mutate(action: "rename" | "delete") {
    if (!detail || mutation.current || detailLoading || conflict) return;
    const file = detail; const taskScope = { ...scope }; const currentEpoch = epoch.current;
    const nextName = name.trim();
    if (action === "rename" && (!nextName || utf8Bytes(nextName) > limits.nameBytes)) { setDetailError("文件名不能为空，且最多 " + limits.nameBytes + " 个 UTF-8 字节。"); return; }
    const perform = async () => {
      if (mutation.current || epoch.current !== currentEpoch) return;
      mutation.current = true; setBusy(action); setDetailError("");
      try {
        if (action === "rename") {
          const result = await fileApi<{ file: FileMetadata }>(filePath(taskScope, "/" + encodeURIComponent(file.id)), { method: "PATCH", body: JSON.stringify({ name: nextName, revision: file.revision }) });
          if (alive.current && epoch.current === currentEpoch) { setDetail(result.file); setName(result.file.name); onNotice("文件名称已保存。"); }
        } else {
          const result = await fileApi<{ deleted: boolean; pending?: boolean }>(filePath(taskScope, "/" + encodeURIComponent(file.id)), { method: "DELETE", body: JSON.stringify({ revision: file.revision }) });
          if (alive.current && epoch.current === currentEpoch) { clearDetail(); onNotice(result.deleted ? "文件已删除。" : "删除请求已记录。文件仍待清理，占用额度将在确认清理后释放。"); }
        }
        refreshFor(taskScope);
      } catch (error) {
        if (alive.current && epoch.current === currentEpoch) { setDetailError(messageOf(error)); if (error instanceof FileApiError && error.status === 409) setConflict(true); }
      } finally { mutation.current = false; if (alive.current && epoch.current === currentEpoch) setBusy(null); }
    };
    if (action === "delete" || scope.environment === "production") onConfirm({
      title: action === "delete" ? "删除文件「" + file.name + "」？" : "修改生产文件名称？",
      message: action === "delete" ? "将删除「" + selectedFunction?.name + "」" + (scope.environment === "production" ? "生产" : "测试") + "环境中的此文件。业务 JSON 中的 fileId 不会自动移除，已有引用可能显示文件缺失。代码回滚不会恢复文件。" : "将立即修改生产文件的显示名称，文件内容和 ID 保持不变。",
      label: action === "delete" ? "确认删除文件" : "确认保存名称", danger: action === "delete", action: perform,
    }); else void perform();
  }
  async function fetchLatest() {
    if (!detail || mutation.current) return;
    const id = detail.id; const currentEpoch = epoch.current; const serial = detailSerial.current;
    setLatestLoading(true);
    try { const result = await fileApi<{ file: FileMetadata }>(filePath(scope, "/" + encodeURIComponent(id))); if (alive.current && epoch.current === currentEpoch && serial === detailSerial.current) setLatest(result.file); }
    catch (error) { if (alive.current && epoch.current === currentEpoch && serial === detailSerial.current) setDetailError(messageOf(error)); }
    finally { if (alive.current && epoch.current === currentEpoch && serial === detailSerial.current) setLatestLoading(false); }
  }
  async function reconcile() {
    if (!scope.functionId || mutation.current) return;
    const taskScope = { ...scope }; const currentEpoch = epoch.current;
    const perform = async () => {
      if (mutation.current || epoch.current !== currentEpoch) return;
      mutation.current = true; setBusy("reconcile");
      try {
        await fileApi(filePath(taskScope, "/reconcile"), { method: "POST", body: JSON.stringify({ limit: 10 }) });
        refreshFor(taskScope);
        if (alive.current && epoch.current === currentEpoch) { clearDetail(); onNotice("已完成一轮检查。仍在写入或结果未确认的项目会继续保留，请查看待处理状态。"); }
        for (const task of queueRef.current.filter((item) => sameScope(item.scope, taskScope) && ["uncertain", "error"].includes(item.status))) void inspectTask(task.id);
      } catch (error) { if (alive.current) onNotice(messageOf(error), true); }
      finally { mutation.current = false; if (alive.current) setBusy(null); }
    };
    guard(() => onConfirm({ title: "检查并清理" + (scope.environment === "production" ? "生产" : "测试") + "文件？", message: "将处理当前空间中已过期、已取消或待核对的上传与删除任务。无法确认结果的任务会保留，不会被直接判定失败。每轮最多检查 10 项。", label: "开始检查", action: perform }));
  }
  async function exportManifest() {
    if (!scope.functionId || mutation.current) return;
    mutation.current = true; setBusy("export");
    try {
      const manifest = await fileApi<unknown>(filePath(scope, "/export"));
      const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" });
      if (!alive.current) return;
      const url = URL.createObjectURL(blob); const link = document.createElement("a");
      link.href = url; link.download = "cloudfn-" + selectedFunction?.name + "-" + scope.environment + "-files.json"; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      onNotice("文件清单已导出，不含文件字节。完整备份还需保存对应文件。");
    } catch (error) { if (alive.current) onNotice(messageOf(error), true); }
    finally { mutation.current = false; if (alive.current) setBusy(null); }
  }
  function beginTransfer(kind: "backup" | "verify") {
    if (!scope.functionId || mutation.current || !directorySupported) return null;
    if (running.current.size || activeChecks.current.size || queueRef.current.some((task) => ACTIVE.has(task.status))) { onNotice("请先等待普通上传完成，或取消并确认队列结果，再进行备份或恢复。", true); return null; }
    mutation.current = true; setBusy(kind); setRestorePlan(null); restoreDirectory.current = null; setRestoreMapping(null); setAllowNewAttempts(false);
    const controller = new AbortController(); transferAbort.current = controller;
    const taskScope: TenantBackupScope = { ...scope, tenantName, functionName: selectedFunction?.name ?? scope.functionId };
    setTransfer({ kind, status: "running", phase: "请选择本机目录", completed: 0, total: 0, message: "操作期间请保持页面打开。" });
    return { controller, taskScope };
  }
  function transferProgress(progress: TransferProgress) { if (alive.current) setTransfer((current) => current ? { ...current, ...progress } : null); }
  function finishTransfer() { mutation.current = false; transferAbort.current = null; if (alive.current) setBusy(null); }
  async function backupFiles() {
    const start = beginTransfer("backup"); if (!start) return;
    try {
      const directory = await pickBackupDirectory();
      const result = await backupToDirectory(directory, start.taskScope, start.controller.signal, transferProgress);
      if (alive.current) {
        setTransfer({ kind: "backup", status: "complete", phase: "文件备份完成", completed: result.manifest.count, total: result.manifest.count, directoryName: result.directoryName,
          message: "已保存 " + result.manifest.count + " 个可用文件（" + bytes(result.manifest.totalBytes) + "）并复核清单。" + (result.manifest.excludedPendingCount ? "另有 " + result.manifest.excludedPendingCount + " 项未就绪任务未包含文件内容。" : "") + "此备份不含函数代码、业务 JSON 或日志。" });
        onNotice("文件内容与校验清单已保存到所选目录的新子目录。");
      }
    } catch (error) {
      if (alive.current) {
        const partial = error instanceof BackupInterrupted; const cancelled = start.controller.signal.aborted || error instanceof DOMException && error.name === "AbortError";
        setTransfer({ kind: "backup", status: partial ? "partial" : cancelled ? "cancelled" : "error", phase: partial ? "备份未完成" : cancelled ? "已取消备份" : "备份未开始", completed: partial ? error.completed : 0, total: partial ? error.total : 0,
          ...(partial ? { directoryName: error.directoryName } : {}), message: (partial ? "这是不完整备份，不能用于恢复。请保留 INCOMPLETE.json 标记并重新备份。" : cancelled ? "未生成完整备份。" : "") + (cancelled ? "" : messageOf(error)) });
      }
    } finally { finishTransfer(); }
  }
  async function prepareRestore() {
    const start = beginTransfer("verify"); if (!start) return;
    let prepared = false;
    try {
      const directory = await pickBackupDirectory();
      const manifest = await verifyBackupDirectory(directory, start.controller.signal, transferProgress);
      if (!alive.current) return;
      prepared = true; restoreDirectory.current = directory;
      setRestorePlan({ manifest, scope: start.taskScope, directoryName: directory.name });
      setBusy("restore-review");
      setTransfer({ kind: "verify", status: "review", phase: "备份完整性校验通过", completed: manifest.count, total: manifest.count, directoryName: directory.name,
        message: "所有文件的数量、大小、路径与 SHA-256 均已校验。请确认下方恢复目标；目前尚未上传任何文件。" });
    } catch (error) {
      if (alive.current) {
        const cancelled = start.controller.signal.aborted || error instanceof DOMException && error.name === "AbortError";
        setTransfer({ kind: "verify", status: cancelled ? "cancelled" : "error", phase: cancelled ? "已取消恢复准备" : "备份校验未通过", completed: 0, total: 0,
          message: (cancelled ? "" : messageOf(error) + " ") + "尚未上传任何文件。" });
      }
    } finally { if (!prepared) finishTransfer(); }
  }
  async function performRestore() {
    const plan = restorePlan; const directory = restoreDirectory.current; const controller = transferAbort.current;
    if (!plan || !directory || !controller || busy !== "restore-review") return;
    restoreDirectory.current = null;
    setBusy("restore"); setTransfer((current) => current ? { ...current, kind: "restore", status: "running", phase: "开始恢复文件", completed: 0, message: "按顺序恢复文件，完成的文件会保留。业务 JSON 引用需要按 ID 映射更新。" } : null); setRestorePlan(null);
    try {
      const result = await restoreFromDirectory(directory, plan.manifest, plan.scope, {
        signal: controller.signal, allowNewAttempts, progress: transferProgress,
        onMapping: (value, name) => { if (alive.current) setRestoreMapping({ value, name }); },
      });
      if (alive.current) {
        setRestoreMapping({ value: result.mapping, name: result.journalName });
        setTransfer({ kind: "restore", status: "complete", phase: "文件恢复完成", completed: plan.manifest.count, total: plan.manifest.count, directoryName: directory.name,
          message: "已恢复到「" + plan.scope.functionName + "」的" + (plan.scope.environment === "production" ? "生产" : "测试") + "环境。旧、新文件 ID 映射已写回备份目录。请按映射更新业务 JSON 中的 fileId；业务数据尚未自动修改。" });
        onNotice("文件已恢复，旧、新 ID 映射已保存。请更新业务引用。");
      }
    } catch (error) {
      if (alive.current) {
        const interrupted = error instanceof RestoreInterrupted;
        if (interrupted) setRestoreMapping({ value: error.mapping, name: error.journalName });
        setTransfer({ kind: "restore", status: interrupted ? "partial" : "error", phase: interrupted ? "恢复未完成" : "无法开始恢复", completed: interrupted ? error.mapping.entries.filter((entry) => entry.status === "ready").length : 0, total: plan.manifest.count, directoryName: directory.name,
          message: messageOf(error) + " 已完成的文件会保留。请保存 ID 映射，核对目标空间后重新选择同一目录和目标继续，避免重复创建。" });
      }
    } finally { restoreDirectory.current = null; refreshFor(plan.scope); finishTransfer(); }
  }
  function stopTransfer() {
    transferAbort.current?.abort();
    if (busy === "restore-review") {
      setRestorePlan(null); restoreDirectory.current = null;
      setTransfer((current) => current ? { ...current, status: "cancelled", phase: "已取消恢复", message: "尚未上传任何文件。" } : null); finishTransfer();
    } else setTransfer((current) => current ? { ...current, message: "正在停止并保留当前结果。请稍等，尚未确认的任务需要后续核对。" } : null);
  }
  function downloadRestoreMapping() {
    if (!restoreMapping) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(restoreMapping.value, null, 2)], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = restoreMapping.name; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const contentPath = detail?.status === "ready" ? safePath(detail.downloadPath, filePath(scope, "/" + encodeURIComponent(detail.id) + "/content")) : undefined;
  const previewable = !!detail && ["image/jpeg", "image/png", "image/webp"].includes(detail.contentType);
  const occupied = listing ? listing.account.totalBytes + listing.account.reservedBytes : 0;

  return <section className="files-view">
    <div className="page-heading"><div><div className="eyebrow">FILES THAT STAY WITH YOUR FUNCTIONS.</div><h1>文件存储 <span>Files</span></h1><p>上传图片与附件，通过文件 ID 关联业务数据。</p></div><button className="btn secondary" disabled={!scope.functionId || !!busy} onClick={() => void exportManifest()} title="导出当前函数当前环境的文件清单，不含文件内容">{busy === "export" ? <Spinner /> : <ArrowDownToLine size={16} />}导出文件清单</button></div>
    {loading && !functions.length ? <div className="panel loading"><Spinner /><span>正在读取函数…</span></div> : !functions.length ? <div className="panel empty-small"><span className="empty-icon"><Files size={28} /></span><h3>先为文件创建一个函数</h3><p>每个函数拥有独立的测试与生产文件空间。</p><button className="btn primary" onClick={onCreateFunction}><Plus size={16} />创建函数</button></div> : <>
      <div className="storage-scope-bar">
        <label className="storage-scope-label"><span>所属函数</span><span className="select-box"><Braces size={15} /><select aria-label="选择文件所属函数" disabled={!!busy} value={scope.functionId} onChange={(event) => changeScope({ tenantId, functionId: event.target.value, environment: "test" })}>{functions.map((fn) => <option value={fn.id} key={fn.id}>{fn.name}</option>)}</select><ChevronDown size={13} /></span></label>
        <fieldset className="storage-environment"><legend>文件环境</legend><div><button className={scope.environment === "test" ? "active" : ""} aria-pressed={scope.environment === "test"} disabled={!!busy} onClick={() => { if (scope.environment !== "test") changeScope({ ...scope, environment: "test" }); }}><ShieldCheck size={14} />测试 Test</button><button className={"production " + (scope.environment === "production" ? "active" : "")} aria-pressed={scope.environment === "production"} disabled={!!busy || !allowProduction} title={allowProduction ? undefined : "生产文件需要管理员或所有者权限"} onClick={() => { if (scope.environment !== "production") changeScope({ ...scope, environment: "production" }); }}><HardDrive size={14} />生产 Production</button></div></fieldset>
        <div className="storage-namespace-note"><LockKeyhole size={14} /><span>私有文件 · 登录后访问</span></div>
      </div>
      <div className={"storage-environment-note " + scope.environment}>{scope.environment === "production" ? <TriangleAlert size={17} /> : <ShieldCheck size={17} />}<div><strong>{scope.environment === "production" ? "当前正在管理生产文件" : "当前正在管理测试文件"}</strong><p>{scope.environment === "production" ? "发布后的函数读取这里的文件信息。文件与代码版本独立，回滚代码不会恢复已删除文件。" : "调试中的 context.files 读取这里。测试文件不会自动发布到生产环境。"}</p></div><span className="storage-environment-tag">{scope.environment.toUpperCase()}</span></div>
      {unavailable && <div className="error-banner" role="alert"><TriangleAlert size={17} /><span>文件存储暂不可用，上传已暂停。请检查服务配置或稍后刷新。</span></div>}
      {!unavailable && uploadsPaused && <div className="error-banner" role="status"><TriangleAlert size={17} /><span>新上传已暂停。已有文件仍可读取、下载与清理。</span></div>}
      <div className="file-overview">
        <section className="file-stat"><span><FolderOpen size={16} />当前文件空间</span><strong>{listing ? listing.stats.count.toLocaleString() : "—"}<small>个文件</small></strong><p>{listing ? "文件占用 " + bytes(listing.stats.totalBytes) + " · 预留 " + bytes(listing.stats.reservedBytes) : "等待读取容量信息"}</p></section>
        <section className="file-stat"><span><HardDrive size={16} />账户容量</span><strong>{listing ? bytes(occupied) : "—"}<small>/ {bytes(limits.accountBytes)}</small></strong><div className="file-capacity-track" role="progressbar" aria-label="账户文件容量使用比例" aria-valuenow={listing ? Math.min(100, Math.round(occupied / limits.accountBytes * 100)) : undefined} aria-valuemin={0} aria-valuemax={100}><i style={{ width: Math.min(100, occupied / limits.accountBytes * 100) + "%" }} /></div><p>{listing ? "文件占用 " + bytes(listing.account.totalBytes) + " · 预留 " + bytes(listing.account.reservedBytes) : "所有函数与环境合计"}</p><p>{listing ? listing.account.count.toLocaleString() + " / " + limits.accountFiles.toLocaleString() + " 个文件 · 待处理 " + listing.account.pendingCount.toLocaleString() + " 项" : "测试与生产共用预算"}</p></section>
        <section className="file-stat"><span><RefreshCw size={16} />当前待处理</span><strong>{listing ? listing.stats.pendingCount.toLocaleString() : "—"}<small>项</small></strong><p>上传、核对与清理完成后更新</p><button className="text-btn" disabled={!!busy || unavailable} onClick={() => void reconcile()}>{busy === "reconcile" ? <Spinner size={12} /> : <RefreshCw size={12} />}检查并清理</button></section>
      </div>
      <section className="panel file-backup-panel" aria-label="文件内容备份与恢复">
        <div className="file-backup-heading"><span className="file-type-icon"><HardDrive size={20} /></span><div><h2>把文件内容保存在自己手中</h2><p>备份当前函数与环境的可用文件，包含原始字节和 SHA-256 校验清单。</p></div><div className="file-backup-buttons"><button className="btn secondary small" disabled={!directorySupported || unavailable || !!busy || hasActive} onClick={() => guard(() => { void backupFiles(); })}><ArrowDownToLine size={14} />备份文件到本机目录</button><button className="btn secondary small" disabled={!directorySupported || uploadDisabled || !!busy || hasActive} onClick={() => guard(() => { void prepareRestore(); })}><ArrowUpFromLine size={14} />从备份目录恢复</button></div></div>
        {!directorySupported ? <p className="file-backup-note">当前浏览器不支持目录访问。可使用上方“导出文件清单”，再在文件详情逐个下载内容。清单本身不包含文件字节。</p> : <p className="file-backup-note">浏览器会请你选择目录。备份写入一个新子目录；恢复前完整校验并确认目标。恢复创建新文件 ID，业务 JSON 的引用需要按映射更新。{hasActive ? "请先完成或取消普通上传队列。" : "恢复顺序执行，并遵守每分钟 30 次初始化限额。"}</p>}
        {transfer && <div className={"file-transfer " + transfer.status} role="status" aria-live="polite"><div className="file-transfer-heading"><strong>{transfer.status === "running" ? <Spinner size={15} /> : transfer.status === "complete" || transfer.status === "review" ? <CheckCircle2 size={15} /> : <TriangleAlert size={15} />}{transfer.phase}</strong><span>{transfer.total ? transfer.completed + " / " + transfer.total : ""}</span>{["running", "review"].includes(transfer.status) && <button className="text-btn" onClick={stopTransfer}>{transfer.status === "review" ? "取消恢复" : "停止操作"}</button>}</div>{transfer.total > 0 && <div className="file-upload-progress"><i style={{ width: Math.min(100, transfer.completed / transfer.total * 100) + "%" }} /></div>}{transfer.name && transfer.status === "running" && <p className="file-transfer-name">{transfer.name}</p>}<p>{transfer.message}</p>{transfer.directoryName && <p className="file-transfer-directory">目录：<code>{transfer.directoryName}</code></p>}
          {restorePlan && transfer.status === "review" && <div className={"file-restore-review " + restorePlan.scope.environment}><dl><div><dt>来源</dt><dd>{restorePlan.manifest.source.tenantName ?? "旧版个人空间备份"} / {restorePlan.manifest.source.functionName} / {restorePlan.manifest.source.environment}</dd></div><div><dt>恢复目标</dt><dd>{restorePlan.scope.tenantName} / {restorePlan.scope.functionName} / <strong>{restorePlan.scope.environment === "production" ? "生产 Production" : "测试 Test"}</strong></dd></div><div><dt>文件内容</dt><dd>{restorePlan.manifest.count} 个 · {bytes(restorePlan.manifest.totalBytes)}</dd></div></dl><p>恢复会保留已有文件，为本次备份生成或复用新的文件 ID，并把恢复记录写回所选目录。已有业务 JSON 不会自动修改。</p><label><input type="checkbox" checked={allowNewAttempts} onChange={(event) => setAllowNewAttempts(event.target.checked)} /><span>允许为已确认取消或失败的会话创建新尝试；尚未确认结果的会话仍会停止并等待核对。</span></label><button className={"btn " + (restorePlan.scope.environment === "production" ? "storage-production-save" : "primary")} onClick={() => void performRestore()}><ArrowUpFromLine size={14} />确认恢复到{restorePlan.scope.environment === "production" ? "生产" : "测试"}环境</button></div>}
          {restoreMapping && <div className="file-mapping-download"><button className="btn secondary small" onClick={downloadRestoreMapping}><ArrowDownToLine size={13} />下载{restoreMapping.value.complete ? "完整" : "当前"}文件 ID 映射</button><span>{restoreMapping.value.entries.filter((entry) => entry.status === "ready").length} 个已确认文件 · {restoreMapping.value.target.functionName} / {restoreMapping.value.target.environment}</span></div>}
        </div>}
      </section>
      <div className={"file-dropzone " + (dragging ? "dragging " : "") + (uploadDisabled ? "disabled" : "")}
        onDragEnter={(event) => { event.preventDefault(); dragDepth.current++; if (!uploadDisabled) setDragging(true); }}
        onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = uploadDisabled ? "none" : "copy"; }}
        onDragLeave={(event) => { event.preventDefault(); if (--dragDepth.current <= 0) { dragDepth.current = 0; setDragging(false); } }}
        onDrop={(event) => { event.preventDefault(); dragDepth.current = 0; setDragging(false); addFiles(Array.from(event.dataTransfer.files)); }}>
        <span className="file-upload-icon"><UploadCloud size={25} /></span><div><h2>{dragging ? "松开即可添加到上传队列" : "把文件拖到这里，或点击选择"}</h2><p>每个文件最多 {bytes(limits.fileBytes)} · 同时上传 {limits.activeUploads} 个 · 图片与附件均可保存</p></div><button className="btn primary" disabled={uploadDisabled || !!busy} onClick={() => fileInput.current?.click()}><Plus size={16} />选择文件</button><input ref={fileInput} className="sr-only" type="file" multiple tabIndex={-1} aria-label="选择要上传的文件" disabled={uploadDisabled || !!busy} onChange={(event) => { addFiles(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
      </div>
      {!!queue.length && <section className="panel file-queue" aria-label="文件上传队列"><div className="panel-toolbar"><div className="panel-title"><UploadCloud size={16} /><h2>上传队列</h2><span className="counter">{totalReady} / {queue.length}</span></div><button className="text-btn" disabled={!queue.some((item) => ["ready", "cancelled"].includes(item.status))} onClick={() => updateQueue((items) => items.filter((item) => !["ready", "cancelled"].includes(item.status)))}>清除已完成</button></div><div className="file-queue-list">{queue.map((task) => <div className={"file-queue-item " + task.status} key={task.id}>
        <span className="file-type-icon">{task.source.type.startsWith("image/") ? <FileImage size={19} /> : <File size={19} />}</span><div className="file-queue-main"><div className="file-queue-title"><strong title={task.source.name}>{task.source.name}</strong><span>{bytes(task.source.size)}</span></div><div className="file-queue-meta"><span>{task.functionName}</span><span className={task.scope.environment === "production" ? "production-text" : ""}>{task.scope.environment === "production" ? "生产" : "测试"}</span><span className={"file-queue-state " + task.status}>{ACTIVE.has(task.status) && task.status !== "queued" ? <Spinner size={11} /> : task.status === "ready" ? <CheckCircle2 size={12} /> : null}{QUEUE_STATUS[task.status]}{task.status === "uploading" ? " " + task.progress + "%" : ""}</span></div>{["uploading", "verifying"].includes(task.status) && <div className={"file-upload-progress " + (task.status === "verifying" ? "verifying" : "")}><i style={{ width: task.progress + "%" }} /></div>}{task.error && <p className="file-queue-error" role="status">{task.error}</p>}</div><div className="file-queue-actions">
          {task.status === "ready" && task.file && <button className="icon-btn" title="复制文件 ID" aria-label={"复制 " + task.source.name + " 的文件 ID"} onClick={() => void copyId(task.file!)}><Copy size={14} /></button>}
          {["uncertain", "error"].includes(task.status) && <><button className="text-btn" disabled={!!busy} onClick={() => void inspectTask(task.id)}>检查状态</button>{!task.cancelRequested && <button className="btn secondary small" disabled={!!busy} onClick={() => void inspectTask(task.id, true)}><RefreshCw size={12} />检查并重试</button>}</>}
          {!["ready", "cancelled", "cancelling"].includes(task.status) && <button className="icon-btn" title="取消此上传" aria-label={"取消上传 " + task.source.name} disabled={!!busy} onClick={() => void cancelTask(task.id)}><X size={15} /></button>}
        </div></div>)}</div><p className="file-queue-note">队列始终绑定添加时的函数与环境。网络异常时先检查结果，页面关闭后可在文件列表的待处理状态中继续核对。</p></section>}
      <div className={"file-layout " + (detail ? "has-detail" : "")}>
        <section className="panel file-list-panel" aria-label="文件列表">
          <div className="panel-toolbar"><div className="panel-title"><Files size={17} /><h2>文件列表</h2></div><button className="icon-btn outlined" aria-label="刷新文件列表" disabled={listLoading || !!busy} onClick={() => setRefresh((value) => value + 1)}><RefreshCw size={15} className={listLoading ? "spin" : ""} /></button></div>
          <form className="file-search" onSubmit={(event) => { event.preventDefault(); changeQuery(prefixInput, query.status, [""]); }}><div className="search-box"><Search size={15} /><input aria-label="按文件名前缀搜索" placeholder="按文件名前缀搜索…" value={prefixInput} disabled={!!busy} onChange={(event) => setPrefixInput(event.target.value)} /></div><label className="select-box"><span className="sr-only">筛选文件状态</span><select value={query.status} disabled={!!busy} onChange={(event) => changeQuery(query.prefix, event.target.value, [""])}><option value="ready">可使用</option><option value="all">全部状态</option>{Object.entries(STATUS).filter(([key]) => key !== "ready").map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select><ChevronDown size={12} /></label><button className="btn secondary small" disabled={!!busy || listLoading} type="submit">搜索</button>{query.prefix && <button className="icon-btn" type="button" aria-label="清除文件搜索" onClick={() => guard(() => { setPrefixInput(""); clearDetail(); setQuery({ ...query, prefix: "", cursors: [""] }); })}><X size={14} /></button>}</form>
          {listLoading ? <div className="loading file-list-loading" role="status"><Spinner size={22} /><span>正在读取文件…</span></div> : listError ? <div className="empty-small file-list-empty" role="alert"><TriangleAlert size={26} /><h3>文件暂时无法读取</h3><p>{listError}</p><button className="btn secondary small" onClick={() => setRefresh((value) => value + 1)}><RefreshCw size={14} />重试</button></div> : listing?.items.length ? <div className="table-scroll"><table className="data-table file-table"><thead><tr><th>名称</th><th>大小</th><th>状态</th><th className="file-date-column">上传时间</th><th /></tr></thead><tbody>{listing.items.map((file) => <tr key={file.id} className={"clickable " + (detail?.id === file.id ? "selected" : "")} onClick={() => openFile(file)}><td><button className="file-name-button" disabled={!!busy} onClick={(event) => { event.stopPropagation(); openFile(file); }}><span className={"file-type-icon " + (file.contentType.startsWith("image/") ? "image" : "")}>{file.contentType.startsWith("image/") ? <FileImage size={19} /> : <File size={19} />}</span><span><strong title={file.name}>{file.name}</strong><small>{file.contentType}</small></span></button></td><td className="mono">{bytes(file.size)}</td><td><FileBadge status={file.status} /></td><td className="file-date-column tabular">{time(file.createdAt)}</td><td><ArrowRight size={13} className="muted" /></td></tr>)}</tbody></table></div> : <div className="empty-small file-list-empty"><span className="empty-icon"><FolderOpen size={29} /></span><h3>{query.prefix ? "没有匹配的文件" : query.status === "ready" ? "这里还没有可用文件" : "没有此状态的文件"}</h3><p>{query.prefix ? "前缀区分大小写，试试更短的关键词。" : query.status === "ready" ? "上传图片或附件，保存完成后就能通过文件 ID 引用。" : "上传或删除结果不明确时，可点击“检查并清理”核对。"}</p>{!query.prefix && query.status === "ready" && <button className="text-btn" disabled={uploadDisabled} onClick={() => fileInput.current?.click()}><Plus size={14} />选择文件上传</button>}</div>}
          <div className="storage-pagination"><span>{listing ? "本页 " + listing.items.length + " 个文件" : "分页展示当前空间的文件"}{query.prefix && <small>名称前缀：{query.prefix}</small>}</span><div><button className="icon-btn outlined" aria-label="上一页文件" disabled={query.cursors.length <= 1 || listLoading || !!busy} onClick={() => changeQuery(query.prefix, query.status, query.cursors.slice(0, -1))}><ArrowLeft size={14} /></button><span>第 {query.cursors.length} 页</span><button className="icon-btn outlined" aria-label="下一页文件" disabled={!listing?.nextCursor || listLoading || !!busy} onClick={() => { if (listing?.nextCursor) changeQuery(query.prefix, query.status, [...query.cursors, listing.nextCursor]); }}><ArrowRight size={14} /></button></div></div>
        </section>
        <section className={"panel file-detail-panel " + (!detail ? "file-detail-placeholder" : "")} aria-label="文件详情">
          {!detail ? <div className="empty-small"><span className="empty-icon"><FileImage size={31} /></span><h3>选择文件查看详情</h3><p>预览图片、复制文件 ID，或下载一份自己的副本。</p><span className="file-detail-hint">私有访问 · 独立文件配额</span></div> : <>
            <div className="panel-toolbar"><div className="panel-title"><File size={16} /><h2>文件详情</h2>{dirty && <span className="storage-dirty">未保存</span>}</div><div className="toolbar-controls"><button className="icon-btn" aria-label="重新读取文件信息" disabled={detailLoading || !!busy} onClick={() => guard(() => { void loadFile(detail.id); })}><RefreshCw size={14} /></button><button className="icon-btn" aria-label="关闭文件详情" disabled={!!busy} onClick={() => guard(clearDetail)}><X size={16} /></button></div></div>
            <div className="file-detail-body">
              {detailLoading ? <div className="loading file-detail-loading"><Spinner /><span>正在读取文件信息…</span></div> : <>
                <div className={"file-preview " + (previewable && contentPath && !previewError ? "has-image" : "")}>{previewable && contentPath && !previewError ? <img src={contentPath} alt={detail.name} onError={() => setPreviewError(true)} /> : <><span>{previewable ? <FileImage size={42} strokeWidth={1.3} /> : <File size={42} strokeWidth={1.3} />}</span><p>{previewError ? "图片暂时无法预览，请检查登录状态或下载文件。" : detail.status !== "ready" ? "文件处理完成后可预览或下载" : "此类型可下载查看"}</p></>}</div>
                <div className="form-field"><label htmlFor="file-display-name">文件名称 <FileBadge status={detail.status} /></label><input id="file-display-name" value={name} disabled={!!busy || detail.status !== "ready"} onChange={(event) => { setName(event.target.value); if (!conflict) setDetailError(""); }} onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key === "s") { event.preventDefault(); mutate("rename"); } }} /><p>{utf8Bytes(name)} / {limits.nameBytes} 字节 · 重命名不改变文件内容</p></div>
                <dl className="file-details"><div><dt>文件 ID</dt><dd><code>{detail.id}</code><button className="icon-btn" title="复制文件 ID" aria-label="复制文件 ID" onClick={() => void copyId(detail)}><Copy size={13} /></button></dd></div><div><dt>内容类型</dt><dd>{detail.contentType}</dd></div><div><dt>大小</dt><dd>{bytes(detail.size)}</dd></div><div><dt>所属环境</dt><dd className={scope.environment === "production" ? "production-text" : ""}>{scope.environment === "production" ? "生产 Production" : "测试 Test"}</dd></div><div><dt>上传时间</dt><dd>{time(detail.createdAt)}</dd></div><div><dt>更新时间</dt><dd>{time(detail.updatedAt)}</dd></div><div><dt>修订</dt><dd><code title={detail.revision}>{detail.revision}</code></dd></div></dl>
              </>}
              {detailError && <div className="storage-editor-error" role="alert"><TriangleAlert size={15} /><div><p>{detailError}</p>{conflict && <button className="text-btn" disabled={latestLoading || !!busy} onClick={() => void fetchLatest()}>{latestLoading ? <Spinner size={12} /> : <RefreshCw size={12} />}读取最新文件信息</button>}</div></div>}
              {latest && <div className="storage-conflict"><h3>服务端最新名称</h3><p className="file-latest-name">{latest.name}</p><p>上方保留了你的名称编辑。核对后可采用最新修订，再次保存。</p><button className="btn secondary small" onClick={() => { setDetail(latest); setLatest(null); setConflict(false); setDetailError(""); }}>采用最新修订</button></div>}
              {detail.status !== "ready" && !detailLoading && <div className="file-pending-help"><TriangleAlert size={15} /><p>此文件尚未可用。取消或删除结果不明确时，预留额度会保留，确认清理后才释放。</p><button className="text-btn" disabled={!!busy} onClick={() => void reconcile()}>检查并清理 <ArrowRight size={12} /></button></div>}
            </div>
            <div className="file-detail-actions">{contentPath && <a className="btn secondary" href={contentPath + (contentPath.includes("?") ? "&" : "?") + "download=1"} download={detail.name}><ArrowDownToLine size={14} />下载</a>}<button className="btn secondary storage-delete" disabled={!!busy || detailLoading || conflict} onClick={() => mutate("delete")}>{busy === "delete" ? <Spinner /> : <Trash2 size={14} />}删除</button><button className={"btn " + (scope.environment === "production" ? "storage-production-save" : "primary")} disabled={!dirty || !!busy || detailLoading || conflict || detail.status !== "ready"} onClick={() => mutate("rename")}>{busy === "rename" ? <Spinner /> : <Save size={14} />}保存名称</button></div>
          </>}
        </section>
      </div>
      <div className="file-footnotes"><p><ShieldCheck size={14} /><span>文件内容由平台保存。云函数通过 <code>context.files.get / list</code> 读取同一空间的文件信息，再把 <code>fileId</code> 写入业务 JSON。下载地址仍要求登录。</span></p><p><Check size={14} /><span>删除文件不会自动移除 JSON 中的引用。文件清单导出不包含字节；待处理项目通过手动检查或维护命令恢复，站点闲置时不会定时清理。</span></p></div>
    </>}
  </section>;
}
