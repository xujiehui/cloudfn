"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ArrowDownToLine, ArrowLeft, ArrowRight, Braces, CheckCircle2, ChevronDown, Database, FileJson, Loader2, LockKeyhole, Plus, RefreshCw, Save, Search, ShieldCheck, Trash2, TriangleAlert, X } from "lucide-react";

import { STORAGE_LIMITS as SHARED_STORAGE_LIMITS, type StorageEnvironment as Environment, type StorageMetadata as Metadata } from "@cloudfn/contracts/storage";
export type StorageNavigationGuard = (action: () => void) => void;
export interface StorageConfirmation { title: string; message: string; label: string; danger?: boolean; action: () => void | Promise<void> }
interface StorageFunction { id: string; name: string }
interface StorageItem extends Metadata { value: unknown }
interface Limits { keyBytes: number; valueBytes: number; accountBytes: number; accountKeys: number; operationsPerInvocation: number; listLimit: number }
interface Listing { items: Metadata[]; nextCursor: string | null; stats: { count: number; totalBytes: number }; limits: Limits; environment: Environment }
interface Editor { key: string; keyEditable: boolean; text: string; originalText: string; revision: string | null; metadata: Metadata | null; loaded: boolean }
interface Scope { tenantId: string; functionId: string; environment: Environment }
interface Props {
  tenantId: string;
  allowProduction: boolean;
  functions: StorageFunction[];
  loading: boolean;
  initialFunctionId: string | null;
  navigationGuardRef: RefObject<StorageNavigationGuard | null>;
  onConfirm: (confirmation: StorageConfirmation) => void;
  onNotice: (text: string, error?: boolean) => void;
  onCreateFunction: () => void;
}

export const STORAGE_LIMITS: Limits = SHARED_STORAGE_LIMITS;
const EMPTY_JSON = "{\n  \n}";
const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;
function bytesLabel(bytes: number) { return bytes < 1024 ? bytes.toLocaleString() + " B" : bytes < 1048576 ? (bytes / 1024).toLocaleString("zh-CN", { maximumFractionDigits: 1 }) + " KiB" : (bytes / 1048576).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " MiB"; }
function timestamp(value: string) { if (!value || Number.isNaN(new Date(value).getTime())) return "—"; return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(value)); }
function messageOf(error: unknown) { return error instanceof Error ? error.message : "请求未完成，请稍后重试。"; }
class StorageError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}
async function storageApi<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin", ...options, headers: { ...(options?.body ? { "content-type": "application/json" } : {}), ...options?.headers } });
  let data: { error?: string | { message?: string; code?: string }; code?: string };
  try { data = await response.json() as typeof data; }
  catch { throw new StorageError(response.status === 401 || response.status === 403 ? "登录状态已失效，请刷新页面重新登录。" : "服务返回了无法读取的响应，请重试。", response.status); }
  if (!response.ok) throw new StorageError(typeof data?.error === "string" ? data.error : data?.error?.message ?? "请求失败（" + response.status + "）", response.status, typeof data?.error === "object" ? data.error?.code : data.code);
  return data as T;
}
function itemPath(scope: Scope, key: string) { return "/api/tenants/" + encodeURIComponent(scope.tenantId) + "/functions/" + encodeURIComponent(scope.functionId) + "/storage/item?" + new URLSearchParams({ environment: scope.environment, key }); }
function Spinner() { return <Loader2 size={16} className="spin" aria-hidden="true" />; }

export default function StoragePanel({ tenantId, allowProduction, functions, loading, initialFunctionId, navigationGuardRef, onConfirm, onNotice, onCreateFunction }: Props) {
  const [selectedScope, setScope] = useState<Scope | null>(null);
  const scope: Scope = selectedScope ?? { tenantId, functionId: functions.find((fn) => fn.id === initialFunctionId)?.id ?? functions[0]?.id ?? "", environment: "test" };
  const [prefixInput, setPrefixInput] = useState("");
  const [query, setQuery] = useState({ prefix: "", cursors: [""] });
  const [listResult, setListResult] = useState<{ requestKey: string; listing: Listing | null; error: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [itemLoading, setItemLoading] = useState(false);
  const [editorError, setEditorError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState<{ item: StorageItem | null } | null>(null);
  const [latestLoading, setLatestLoading] = useState(false);
  const [latestError, setLatestError] = useState("");
  const [busy, setBusy] = useState<"save" | "delete" | "export" | null>(null);
  const scopeEpoch = useRef(0);
  const listRequest = useRef(0);
  const itemRequest = useRef(0);
  const latestRequest = useRef(0);
  const mutationPending = useRef(false);
  const alive = useRef(true);
  const dirty = !!editor?.loaded && (editor.text !== editor.originalText || (editor.keyEditable && editor.key !== ""));
  const selectedFunction = functions.find((fn) => fn.id === scope.functionId);
  const page = query.cursors.length;
  const cursor = query.cursors.at(-1) ?? "";
  const requestKey = JSON.stringify([scope.tenantId, scope.functionId, scope.environment, query.prefix, cursor, refresh]);
  const listLoading = !!scope.functionId && listResult?.requestKey !== requestKey;
  const listing = listResult?.requestKey === requestKey ? listResult.listing : null;
  const listError = listResult?.requestKey === requestKey ? listResult.error : "";
  const limits = listing?.limits ?? STORAGE_LIMITS;

  const clearEditor = useCallback(() => {
    itemRequest.current += 1; latestRequest.current += 1;
    setEditor(null); setItemLoading(false); setEditorError(""); setConflict(false); setLatest(null); setLatestLoading(false); setLatestError("");
  }, []);
  const guarded = useCallback((action: () => void) => {
    if (mutationPending.current) { onNotice("操作正在完成，请稍等。", true); return; }
    if (!dirty) { action(); return; }
    onConfirm({ title: "还有未保存的数据", message: "继续后，本次 JSON 与 key 编辑会被丢弃。你可以先取消并保存数据。", label: "丢弃编辑并继续", action: () => { clearEditor(); action(); } });
  }, [dirty, clearEditor, onConfirm, onNotice]);
  useEffect(() => {
    navigationGuardRef.current = guarded;
    return () => { if (navigationGuardRef.current === guarded) navigationGuardRef.current = null; };
  }, [navigationGuardRef, guarded]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; scopeEpoch.current += 1; itemRequest.current += 1; latestRequest.current += 1; listRequest.current += 1; };
  }, []);
  useEffect(() => {
    if (!dirty && !busy) return;
    const listener = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", listener);
    return () => window.removeEventListener("beforeunload", listener);
  }, [dirty, busy]);
  useEffect(() => {
    if (!scope.functionId) return;
    const serial = ++listRequest.current;
    const controller = new AbortController();
    const params = new URLSearchParams({ environment: scope.environment, prefix: query.prefix, cursor, limit: "50" });
    void storageApi<Listing>("/api/tenants/" + encodeURIComponent(scope.tenantId) + "/functions/" + encodeURIComponent(scope.functionId) + "/storage?" + params, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted && serial === listRequest.current) setListResult({ requestKey, listing: data, error: "" }); })
      .catch((error) => { if (!controller.signal.aborted && serial === listRequest.current) { setListResult({ requestKey, listing: null, error: messageOf(error) }); } });
    return () => controller.abort();
  }, [scope.tenantId, scope.functionId, scope.environment, query.prefix, cursor, requestKey]);

  function changeScope(next: Scope) {
    if (next.tenantId !== tenantId || (next.environment === "production" && !allowProduction)) return;
    guarded(() => {
      scopeEpoch.current += 1; listRequest.current += 1; clearEditor();
      setScope(next); setPrefixInput(""); setQuery({ prefix: "", cursors: [""] });
    });
  }
  function changeQuery(prefix: string, cursors: string[]) {
    guarded(() => { listRequest.current += 1; clearEditor(); setQuery({ prefix, cursors }); setRefresh((value) => value + 1); });
  }
  async function loadItem(key: string) {
    const serial = ++itemRequest.current;
    const epoch = scopeEpoch.current;
    latestRequest.current += 1;
    setItemLoading(true); setEditorError(""); setConflict(false); setLatest(null); setLatestError(""); setLatestLoading(false);
    setEditor({ key, keyEditable: false, text: "", originalText: "", revision: null, metadata: null, loaded: false });
    try {
      const data = await storageApi<{ item: StorageItem | null }>(itemPath(scope, key));
      if (!alive.current || serial !== itemRequest.current || epoch !== scopeEpoch.current) return;
      if (!data.item) { setEditorError("这个 key 已不存在。请刷新列表，或新建一个 key。"); setRefresh((value) => value + 1); return; }
      const text = JSON.stringify(data.item.value, null, 2);
      setEditor({ key: data.item.key, keyEditable: false, text, originalText: text, revision: data.item.revision, metadata: data.item, loaded: true });
    } catch (error) { if (alive.current && serial === itemRequest.current && epoch === scopeEpoch.current) setEditorError(messageOf(error)); }
    finally { if (alive.current && serial === itemRequest.current && epoch === scopeEpoch.current) setItemLoading(false); }
  }
  function openItem(key: string) {
    if (editor?.key === key && !editor.keyEditable) return;
    guarded(() => { void loadItem(key); });
  }
  function createItem() {
    guarded(() => { clearEditor(); setEditor({ key: "", keyEditable: true, text: EMPTY_JSON, originalText: EMPTY_JSON, revision: null, metadata: null, loaded: true }); });
  }
  function parseEditor(): { value: unknown; canonical: string } | null {
    if (!editor) return null;
    if (!editor.key.length) { setEditorError("请输入 key。创建后，key 不可修改。"); return null; }
    if (utf8Bytes(editor.key) > limits.keyBytes) { setEditorError("key 超过 " + limits.keyBytes + " 字节上限，请缩短名称。"); return null; }
    try {
      const value: unknown = JSON.parse(editor.text);
      const canonical = JSON.stringify(value, (_key, item) => { if (typeof item === "number" && !Number.isFinite(item)) throw new Error("nonfinite"); return item; });
      if (utf8Bytes(canonical) > limits.valueBytes) { setEditorError("JSON 值超过 " + bytesLabel(limits.valueBytes) + " 上限（按 UTF-8 紧凑 JSON 计算）。"); return null; }
      return { value, canonical };
    } catch { setEditorError("请输入有效的 JSON；检查引号、逗号、括号与数字范围。"); return null; }
  }
  function showMutationError(error: unknown) {
    const conflicted = error instanceof StorageError && error.status === 409;
    setConflict(conflicted); setLatest(null); setLatestError("");
    setEditorError(conflicted ? "此 key 已被其他操作修改、创建或删除。你的编辑已保留，请读取最新值并合并后重试。" : messageOf(error));
  }
  async function saveItem(value: unknown, draft: Editor) {
    if (mutationPending.current) return;
    const epoch = scopeEpoch.current;
    mutationPending.current = true; setBusy("save"); setEditorError("");
    try {
      const data = await storageApi<{ item: Metadata }>("/api/tenants/" + encodeURIComponent(scope.tenantId) + "/functions/" + encodeURIComponent(scope.functionId) + "/storage/item", { method: "PUT", body: JSON.stringify({ environment: scope.environment, key: draft.key, value, ifRevision: draft.revision }) });
      if (!alive.current || epoch !== scopeEpoch.current) return;
      const text = JSON.stringify(value, null, 2);
      setEditor({ key: draft.key, keyEditable: false, text, originalText: text, revision: data.item.revision, metadata: { ...data.item, createdAt: data.item.createdAt ?? draft.metadata?.createdAt ?? data.item.updatedAt }, loaded: true });
      setConflict(false); setLatest(null); setRefresh((previous) => previous + 1);
      onNotice((scope.environment === "production" ? "生产" : "测试") + "数据已保存。");
    } catch (error) { if (alive.current && epoch === scopeEpoch.current) showMutationError(error); }
    finally { mutationPending.current = false; if (alive.current && epoch === scopeEpoch.current) setBusy(null); }
  }
  function requestSave() {
    if (!editor?.loaded || mutationPending.current || conflict) return;
    const parsed = parseEditor();
    if (!parsed) return;
    const draft = { ...editor };
    if (scope.environment === "production") {
      onConfirm({ title: "确认写入生产数据？", message: "将保存函数「" + selectedFunction?.name + "」生产环境的 key「" + draft.key + "」。所有线上版本会立即读到新值，代码回滚不会撤销本次写入。", label: "确认写入生产环境", danger: true, action: () => saveItem(parsed.value, draft) });
    } else void saveItem(parsed.value, draft);
  }
  function requestDelete() {
    if (!editor?.loaded || editor.revision === null || mutationPending.current || conflict) return;
    const draft = { ...editor };
    const epoch = scopeEpoch.current;
    onConfirm({ title: scope.environment === "production" ? "确认删除生产数据？" : "删除这个 key？", message: "将永久删除函数「" + selectedFunction?.name + "」" + (scope.environment === "production" ? "生产" : "测试") + "环境的 key「" + draft.key + "」。" + (scope.environment === "production" ? "这会立即影响线上调用，代码回滚不会恢复数据。" : "此操作无法撤销。") + (dirty ? "此 key 未保存的编辑也会被丢弃。" : ""), label: scope.environment === "production" ? "确认删除生产数据" : "删除 key", danger: true, action: async () => {
      if (mutationPending.current || epoch !== scopeEpoch.current) return;
      mutationPending.current = true; setBusy("delete"); setEditorError("");
      try {
        await storageApi<{ deleted: boolean }>("/api/tenants/" + encodeURIComponent(scope.tenantId) + "/functions/" + encodeURIComponent(scope.functionId) + "/storage/item", { method: "DELETE", body: JSON.stringify({ environment: scope.environment, key: draft.key, ifRevision: draft.revision }) });
        if (!alive.current || epoch !== scopeEpoch.current) return;
        clearEditor(); setQuery((old) => ({ prefix: old.prefix, cursors: [""] })); setRefresh((value) => value + 1); onNotice("key 已删除。");
      } catch (error) { if (alive.current && epoch === scopeEpoch.current) showMutationError(error); }
      finally { mutationPending.current = false; if (alive.current && epoch === scopeEpoch.current) setBusy(null); }
    } });
  }
  async function getLatest() {
    if (!editor || mutationPending.current || !conflict) return;
    const serial = ++latestRequest.current;
    const epoch = scopeEpoch.current;
    setLatestLoading(true); setLatestError("");
    try {
      const data = await storageApi<{ item: StorageItem | null }>(itemPath(scope, editor.key));
      if (alive.current && serial === latestRequest.current && epoch === scopeEpoch.current) setLatest(data);
    } catch (error) { if (alive.current && serial === latestRequest.current && epoch === scopeEpoch.current) setLatestError(messageOf(error)); }
    finally { if (alive.current && serial === latestRequest.current && epoch === scopeEpoch.current) setLatestLoading(false); }
  }
  function adoptLatest() {
    if (!latest || !editor || latestLoading) return;
    latestRequest.current += 1;
    setEditor({ ...editor, keyEditable: false, revision: latest.item?.revision ?? null, originalText: latest.item ? JSON.stringify(latest.item.value, null, 2) : "", metadata: latest.item });
    setConflict(false); setLatest(null); setEditorError(""); onNotice("已采用最新修订，你的 JSON 编辑已保留。请检查后再次保存。");
  }
  async function exportNamespace() {
    if (!scope.functionId || mutationPending.current) return;
    const epoch = scopeEpoch.current;
    mutationPending.current = true; setBusy("export");
    try {
      const response = await fetch("/api/tenants/" + encodeURIComponent(scope.tenantId) + "/functions/" + encodeURIComponent(scope.functionId) + "/storage/export?" + new URLSearchParams({ environment: scope.environment }), { credentials: "same-origin" });
      if (!response.ok) {
        const data = await response.json().catch(() => null) as { error?: { message?: string } } | null;
        throw new Error(data?.error?.message ?? "导出失败，请稍后重试。");
      }
      const blob = await response.blob();
      if (!alive.current || epoch !== scopeEpoch.current) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a"); link.href = url; link.download = "cloudfn-" + selectedFunction?.name + "-" + scope.environment + "-storage.json"; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      onNotice("已导出当前函数的全部" + (scope.environment === "production" ? "生产" : "测试") + "数据。");
    } catch (error) { if (alive.current && epoch === scopeEpoch.current) onNotice(messageOf(error), true); }
    finally { mutationPending.current = false; if (alive.current && epoch === scopeEpoch.current) setBusy(null); }
  }

  return <section className="storage-view">
    <div className="page-heading"><div><div className="eyebrow">SMALL DATA. LASTING STATE.</div><h1>数据存储 <span>Storage</span></h1><p>为函数持久保存 JSON 数据，测试与生产环境独立隔离。</p></div><button className="btn secondary" disabled={!scope.functionId || !!busy} onClick={() => void exportNamespace()} title="导出当前函数、当前环境的全部数据，不受前缀筛选影响">{busy === "export" ? <Spinner /> : <ArrowDownToLine size={16} />}导出此环境</button></div>
    {loading && !functions.length ? <div className="panel loading"><Spinner /><span>正在读取函数…</span></div> : !functions.length ? <div className="panel empty-small"><span className="empty-icon"><Database size={27} /></span><h3>先为数据创建一个函数</h3><p>每个函数拥有独立的测试与生产存储空间。</p><button className="btn primary" onClick={onCreateFunction}><Plus size={16} />创建函数</button></div> : <>
      <div className="storage-scope-bar">
        <label className="storage-scope-label"><span>所属函数</span><span className="select-box"><Braces size={15} /><select aria-label="选择存储所属函数" value={scope.functionId} disabled={!!busy} onChange={(event) => changeScope({ tenantId, functionId: event.target.value, environment: "test" })}>{functions.map((fn) => <option key={fn.id} value={fn.id}>{fn.name}</option>)}</select><ChevronDown size={13} /></span></label>
        <fieldset className="storage-environment"><legend>数据环境</legend><div><button aria-pressed={scope.environment === "test"} className={scope.environment === "test" ? "active" : ""} disabled={!!busy} onClick={() => { if (scope.environment !== "test") changeScope({ ...scope, environment: "test" }); }}><ShieldCheck size={14} />测试 Test</button><button aria-pressed={scope.environment === "production"} className={"production " + (scope.environment === "production" ? "active" : "")} disabled={!!busy || !allowProduction} title={allowProduction ? undefined : "生产数据需要管理员或所有者权限"} onClick={() => { if (scope.environment !== "production") changeScope({ ...scope, environment: "production" }); }}><Database size={14} />生产 Production</button></div></fieldset>
        <div className="storage-namespace-note"><LockKeyhole size={14} /><span>按函数隔离 · 各版本共享</span></div>
      </div>
      <div className={"storage-environment-note " + scope.environment}>{scope.environment === "production" ? <TriangleAlert size={17} /> : <ShieldCheck size={17} />}<div><strong>{scope.environment === "production" ? "当前正在查看生产数据" : "当前正在查看测试数据"}</strong><p>{scope.environment === "production" ? "HTTP 调用读写这里。保存和删除将立即影响线上函数；每次操作都会要求确认。" : "调试写入测试数据。这里的修改与线上生产数据互不影响。"}</p></div><span className="storage-environment-tag">{scope.environment.toUpperCase()}</span></div>
      <div className={"storage-layout " + (editor ? "has-editor" : "")}>
        <section className="panel storage-list-panel" aria-label="存储键列表">
          <div className="panel-toolbar storage-toolbar"><div className="panel-title"><Database size={16} /><h2>键值数据</h2></div><div className="toolbar-controls"><button className="icon-btn outlined" aria-label="刷新存储列表" disabled={listLoading || !!busy} onClick={() => setRefresh((value) => value + 1)}><RefreshCw size={15} className={listLoading ? "spin" : ""} /></button><button className="btn primary small" disabled={!!busy} onClick={createItem}><Plus size={14} />新建 key</button></div></div>
          <form className="storage-search" onSubmit={(event) => { event.preventDefault(); changeQuery(prefixInput, [""]); }}><div className="search-box"><Search size={15} /><input aria-label="按 key 前缀搜索" placeholder="按 key 前缀搜索，如 settings:" value={prefixInput} onChange={(event) => setPrefixInput(event.target.value)} disabled={!!busy} /></div><button className="btn secondary small" disabled={!!busy || listLoading} type="submit">搜索</button>{query.prefix && <button className="icon-btn" aria-label="清除前缀筛选" title="清除前缀筛选" disabled={!!busy} onClick={() => { guarded(() => { setPrefixInput(""); clearEditor(); setQuery({ prefix: "", cursors: [""] }); setRefresh((value) => value + 1); }); }} type="button"><X size={15} /></button>}</form>
          {listLoading ? <div className="loading storage-loading" role="status"><Spinner /><span>正在读取{scope.environment === "production" ? "生产" : "测试"}数据…</span></div> : listError ? <div className="empty-small storage-load-error" role="alert"><TriangleAlert size={26} /><h3>数据暂时无法读取</h3><p>{listError}</p><button className="btn secondary small" onClick={() => setRefresh((value) => value + 1)}><RefreshCw size={14} />重试</button></div> : listing?.items.length ? <div className="table-scroll"><table className="data-table storage-table"><thead><tr><th>Key</th><th>大小</th><th>修订</th><th>更新时间</th></tr></thead><tbody>{listing.items.map((item) => <tr key={item.key} className={"clickable " + (editor?.key === item.key && !editor.keyEditable ? "selected" : "")} onClick={() => openItem(item.key)}><td><button className="text-btn mono storage-key" title={item.key} disabled={!!busy} onClick={(event) => { event.stopPropagation(); openItem(item.key); }}>{item.key}</button></td><td className="mono">{bytesLabel(item.bytes)}</td><td><code className="storage-revision" title={item.revision}>{item.revision.slice(0, 8)}</code></td><td className="tabular">{timestamp(item.updatedAt)}</td></tr>)}</tbody></table></div> : <div className="empty-small storage-empty"><span className="empty-icon"><Database size={25} /></span><h3>{query.prefix ? "没有匹配的 key" : page > 1 ? "这一页暂时没有数据" : "这里还没有数据"}</h3><p>{query.prefix ? "前缀区分大小写，试试更短的关键词。" : page > 1 ? "数据可能已更新，请返回上一页或刷新。" : "新建一个 JSON 值，或在函数中使用 context.storage.set()。"}</p>{!query.prefix && page === 1 && <button className="text-btn" onClick={createItem} disabled={!!busy}><Plus size={14} />创建第一个 key</button>}</div>}
          <div className="storage-pagination"><span>{listing ? "当前空间 " + listing.stats.count.toLocaleString() + " 个键 · " + bytesLabel(listing.stats.totalBytes) : "当前空间"}{query.prefix && <small>前缀：{query.prefix}</small>}</span><div><button className="icon-btn outlined" aria-label="上一页存储数据" disabled={page <= 1 || listLoading || !!busy} onClick={() => changeQuery(query.prefix, query.cursors.slice(0, -1))}><ArrowLeft size={14} /></button><span>第 {page} 页</span><button className="icon-btn outlined" aria-label="下一页存储数据" disabled={!listing?.nextCursor || listLoading || !!busy} onClick={() => { if (listing?.nextCursor) changeQuery(query.prefix, [...query.cursors, listing.nextCursor]); }}><ArrowRight size={14} /></button></div></div>
        </section>
        <section className={"panel storage-editor-panel " + (!editor ? "storage-editor-placeholder" : "")} aria-label="JSON 数据详情">
          {!editor ? <div className="empty-small"><span className="empty-icon"><FileJson size={29} /></span><h3>选择一个 key 查看数据</h3><p>直接编辑 JSON 值，保存时校验修订以避免覆盖其他操作。</p><span className="storage-editor-hint">JSON · {bytesLabel(limits.valueBytes)} / 值</span></div> : <>
            <div className="panel-toolbar storage-editor-heading"><div className="panel-title"><FileJson size={17} /><h2>{editor.keyEditable ? "新建数据" : "数据详情"}</h2>{dirty && <span className="storage-dirty">未保存</span>}</div><div className="toolbar-controls">{!editor.keyEditable && <button className="icon-btn" title="重新读取，丢弃本地编辑" aria-label="重新读取当前 key" disabled={itemLoading || !!busy} onClick={() => guarded(() => { void loadItem(editor.key); })}><RefreshCw size={15} /></button>}<button className="icon-btn" aria-label="关闭数据详情" disabled={!!busy} onClick={() => guarded(clearEditor)}><X size={17} /></button></div></div>
            <div className="storage-editor-body"><div className="form-field"><label htmlFor="storage-key">Key {!editor.keyEditable && <span className="storage-key-fixed"><LockKeyhole size={11} />创建后固定</span>}</label><input id="storage-key" className="mono" value={editor.key} readOnly={!editor.keyEditable} disabled={!!busy} autoComplete="off" spellCheck={false} placeholder="例如 settings:theme" onChange={(event) => { latestRequest.current += 1; setEditor((old) => old ? { ...old, key: event.target.value } : old); setEditorError(""); setConflict(false); setLatest(null); setLatestError(""); setLatestLoading(false); }} /><p>{utf8Bytes(editor.key)} / {limits.keyBytes} 字节 · UTF-8</p></div>
            {itemLoading ? <div className="loading storage-detail-loading"><Spinner /><span>正在读取 JSON…</span></div> : editor.loaded && <>
              <div className="mini-heading"><h3><label htmlFor="storage-value">JSON 值</label></h3><button className="text-btn" disabled={!!busy} onClick={() => { try { const value = JSON.parse(editor.text); const formatted = JSON.stringify(value, (_key, item) => { if (typeof item === "number" && !Number.isFinite(item)) throw new Error("nonfinite"); return item; }, 2); setEditor({ ...editor, text: formatted }); if (!conflict) setEditorError(""); } catch { setEditorError("请输入有效且数字范围有限的 JSON 后再格式化。"); } }}>格式化</button></div>
              <textarea id="storage-value" className="json-input storage-json" value={editor.text} disabled={!!busy} spellCheck={false} autoCapitalize="off" autoCorrect="off" onChange={(event) => { setEditor((old) => old ? { ...old, text: event.target.value } : old); if (!conflict) setEditorError(""); }} onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === "s") { event.preventDefault(); requestSave(); } }} />
              <div className="storage-value-info"><span>支持对象、数组及 JSON 基础值</span><span>上限 {bytesLabel(limits.valueBytes)}</span></div>
              {editor.metadata && <dl className="storage-item-meta"><div><dt>修订</dt><dd className="mono" title={editor.metadata.revision}>{editor.metadata.revision}</dd></div><div><dt>大小</dt><dd>{bytesLabel(editor.metadata.bytes)}</dd></div><div><dt>更新时间</dt><dd>{timestamp(editor.metadata.updatedAt)} · 上海时间</dd></div></dl>}
            </>}
            {editorError && <div className="storage-editor-error" role="alert"><TriangleAlert size={16} /><div><p>{editorError}</p>{conflict && <button className="text-btn" disabled={latestLoading || !!busy} onClick={() => void getLatest()}>{latestLoading ? <Spinner /> : <RefreshCw size={13} />}读取最新值以合并</button>}{!editor.loaded && !itemLoading && <button className="text-btn" onClick={() => void loadItem(editor.key)}>重新读取</button>}</div></div>}
            {latestError && <p className="form-error" role="alert">{latestError}</p>}
            {latest && <div className="storage-conflict"><h3>服务端最新值 <small>{latest.item?.revision.slice(0, 8) ?? "已删除"}</small></h3>{latest.item ? <pre>{JSON.stringify(latest.item.value, null, 2)}</pre> : <p>该 key 已被删除。采用最新修订后，再次保存将重新创建此 key。</p>}<p>本地 JSON 保留在上方。请对照最新值手动合并，然后采用这次读取的修订。此按钮不会保存数据。</p><button className="btn secondary small" disabled={latestLoading} onClick={adoptLatest}>已合并，采用最新修订</button></div>}
            </div>
            <div className="storage-editor-footer">{editor.revision !== null && <button className="btn secondary storage-delete" disabled={!editor.loaded || !!busy || conflict} onClick={requestDelete}>{busy === "delete" ? <Spinner /> : <Trash2 size={14} />}删除</button>}<span className={"storage-footer-environment " + scope.environment}>{scope.environment === "production" ? <TriangleAlert size={12} /> : <ShieldCheck size={12} />}{scope.environment === "production" ? "生产环境" : "测试环境"}</span><button className={"btn " + (scope.environment === "production" ? "storage-production-save" : "primary")} disabled={!editor.loaded || !!busy || conflict || (!dirty && editor.revision !== null)} onClick={requestSave}>{busy === "save" ? <Spinner /> : <Save size={14} />}{editor.revision === null ? "创建数据" : "保存数据"}</button></div>
          </>}
        </section>
      </div>
      <div className="storage-budget-note"><CheckCircle2 size={14} /><p>本服务存储预算：账号共 {bytesLabel(limits.accountBytes)} / {limits.accountKeys.toLocaleString()} 个键；每值 {bytesLabel(limits.valueBytes)}，每次调用最多 {limits.operationsPerInvocation} 次存储操作。列表每页最多 {limits.listLimit} 条。导出包含当前函数当前环境全部数据。</p></div>
    </>}
  </section>;
}

