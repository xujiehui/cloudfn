"use client";

import { useCallback, useEffect, useRef, useState, type ComponentType, type RefObject } from "react";
import { Check, Copy, Loader2, Plus, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import type { MemberRole, TenantSummary } from "@cloudfn/contracts/tenancy";
import Dialog from "./console-dialog";
import { errorText, requestJson, ROLE_LABEL, type TenantBootstrap } from "./tenant-client";
import type { StorageNavigationGuard } from "./storage-panel";

export interface TenantConsoleProps {
  tenant: TenantSummary;
  tenants: TenantSummary[];
  user: TenantBootstrap["user"];
  workspaceGuardRef: RefObject<StorageNavigationGuard | null>;
  onSwitchTenant: (tenantId: string) => void;
  onCreateTenant: () => void;
  onTenantUpdated: (preferredId?: string) => Promise<void>;
}
interface InvitePreview { invite: { tenantName: string; tenantSlug: string; role: MemberRole; targetUserId: string | null; targetEmail: string | null; expiresAt: string }; canAccept: boolean }

export default function WorkspaceShell({ component: Console }: { component: ComponentType<TenantConsoleProps> }) {
  const [bootstrap, setBootstrap] = useState<TenantBootstrap | null>(null);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState(""); const [slug, setSlug] = useState(""); const [createError, setCreateError] = useState("");
  const [busy, setBusy] = useState(false);
  const [inviteToken, setInviteToken] = useState(""); const [invite, setInvite] = useState<InvitePreview | null>(null);
  const [inviteError, setInviteError] = useState(""); const [previewedToken, setPreviewedToken] = useState("");
  const inviteLoading = !!inviteToken && previewedToken !== inviteToken;
  const signedInUserId = bootstrap?.user.id;
  const [copied, setCopied] = useState(false);
  const workspaceGuardRef = useRef<StorageNavigationGuard | null>(null);
  const bootstrapRequest = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const load = useCallback(async (preferredId?: string) => {
    bootstrapRequest.current?.abort();
    const controller = new AbortController(); bootstrapRequest.current = controller;
    try {
      const data = await requestJson<TenantBootstrap>("/api/tenants", { signal: controller.signal });
      if (!alive.current || controller.signal.aborted) return;
      setBootstrap(data); setError("");
      setSelected((previous) => {
        const wanted = preferredId ?? previous;
        return data.tenants.some((tenant) => tenant.id === wanted) ? wanted : data.defaultTenantId;
      });
    } catch (cause) { if (alive.current && !controller.signal.aborted) setError(errorText(cause)); }
  }, []);
  useEffect(() => { alive.current = true; let active = true; queueMicrotask(() => { if (active) void load(); }); return () => { active = false; alive.current = false; bootstrapRequest.current?.abort(); }; }, [load]);
  useEffect(() => {
    const readInvitation = () => {
      const params = new URLSearchParams(window.location.hash.slice(1)); const token = params.get("invite");
      if (!token) return;
      params.delete("invite"); const remaining = params.toString();
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search + (remaining ? "#" + remaining : ""));
      const open = () => { setInvite(null); setInviteError(""); setPreviewedToken(""); setCopied(false); setInviteToken(token); };
      if (workspaceGuardRef.current) workspaceGuardRef.current(open); else open();
    };
    readInvitation(); window.addEventListener("hashchange", readInvitation);
    return () => window.removeEventListener("hashchange", readInvitation);
  }, []);
  useEffect(() => {
    if (!inviteToken || !signedInUserId) return;
    const controller = new AbortController();
    void requestJson<InvitePreview>("/api/tenant-invites/preview", { method: "POST", body: JSON.stringify({ token: inviteToken }), signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setInvite(value); })
      .catch((cause) => { if (!controller.signal.aborted) setInviteError(errorText(cause)); })
      .finally(() => { if (!controller.signal.aborted) setPreviewedToken(inviteToken); });
    return () => controller.abort();
  }, [inviteToken, signedInUserId]); // The signed-in identity, not workspace selection, owns an invitation.

  function guarded(action: () => void) { if (busy) return; if (workspaceGuardRef.current) workspaceGuardRef.current(action); else action(); }
  async function createTenant() {
    if (busy || !name.trim()) return;
    if (slug && !/^[a-z][a-z0-9-]{2,47}$/.test(slug)) { setCreateError("访问标识使用 3–48 位小写字母、数字或连字符，以字母开头。"); return; }
    setBusy(true); setCreateError("");
    try {
      const result = await requestJson<{ tenant: TenantSummary }>("/api/tenants", { method: "POST", body: JSON.stringify({ name: name.trim(), ...(slug ? { slug } : {}) }) });
      await load(result.tenant.id); if (alive.current) setCreating(false);
    } catch (cause) { if (alive.current) setCreateError(errorText(cause)); }
    finally { if (alive.current) setBusy(false); }
  }
  async function acceptInvitation() {
    if (busy || !invite?.canAccept) return;
    setBusy(true); setInviteError("");
    try {
      const result = await requestJson<{ tenant: TenantSummary }>("/api/tenant-invites/accept", { method: "POST", body: JSON.stringify({ token: inviteToken }) });
      await load(result.tenant.id); if (alive.current) { setInviteToken(""); setInvite(null); }
    } catch (cause) { if (alive.current) setInviteError(errorText(cause)); }
    finally { if (alive.current) setBusy(false); }
  }
  const tenant = bootstrap?.tenants.find((item) => item.id === selected);
  return <>
    {bootstrap && tenant ? <Console key={bootstrap.user.id + ":" + tenant.id + ":" + tenant.role + ":" + tenant.status} tenant={tenant} tenants={bootstrap.tenants} user={bootstrap.user} workspaceGuardRef={workspaceGuardRef}
      onSwitchTenant={(id) => { if (id !== selected && bootstrap.tenants.some((item) => item.id === id)) guarded(() => setSelected(id)); }}
      onCreateTenant={() => guarded(() => { setName(""); setSlug(""); setCreateError(""); setCreating(true); })} onTenantUpdated={load} /> :
      <main className="workspace-bootstrap"><img className="brand-mark" src="/brand/cloudfn-mark.svg" width={52} height={52} alt="CloudFn Lite" /><h1>CloudFn Lite 工作空间</h1>{error ? <><p role="alert"><TriangleAlert size={18} />{error}</p><button className="btn primary" onClick={() => void load()}><RefreshCw size={15} />重新连接</button></> : <p role="status"><Loader2 className="spin" size={20} />正在验证身份并载入工作空间…</p>}</main>}
    {error && bootstrap && <div className="workspace-refresh-error" role="alert">{error}<button className="text-btn" onClick={() => void load()}>重试</button></div>}
    {creating && <Dialog title="创建团队工作空间" description="团队独立拥有函数、测试与生产数据、文件和服务密钥。" onClose={() => setCreating(false)} busy={busy} footer={<><button className="btn secondary" disabled={busy} onClick={() => setCreating(false)}>取消</button><button className="btn primary" disabled={busy || !name.trim()} onClick={() => void createTenant()}>{busy ? <Loader2 className="spin" size={16} /> : <Plus size={16} />}创建工作空间</button></>}>
      <form onSubmit={(event) => { event.preventDefault(); void createTenant(); }}><div className="form-field"><label htmlFor="workspace-name">工作空间名称</label><input id="workspace-name" maxLength={100} value={name} onChange={(event) => setName(event.target.value)} disabled={busy} placeholder="例如 产品研发团队" /></div><div className="form-field"><label htmlFor="workspace-slug">访问标识 <span className="optional">可选</span></label><input id="workspace-slug" maxLength={48} value={slug} onChange={(event) => setSlug(event.target.value)} disabled={busy} placeholder="例如 product-team" autoComplete="off" /><p>用于 /t/访问标识/f/函数名。留空时自动生成，创建后保持固定。</p></div>{createError && <p className="form-error" role="alert">{createError}</p>}<button className="sr-only" type="submit" tabIndex={-1}>创建</button></form>
    </Dialog>}
    {inviteToken && bootstrap && <Dialog title="工作空间邀请" description="核对目标身份与角色后，再决定是否加入。" onClose={() => { setInviteToken(""); setInvite(null); }} busy={busy} footer={<><button className="btn secondary" disabled={busy} onClick={() => { setInviteToken(""); setInvite(null); }}>暂不加入</button><button className="btn primary" disabled={busy || inviteLoading || !invite?.canAccept} onClick={() => void acceptInvitation()}>{busy ? <Loader2 className="spin" size={16} /> : <Check size={16} />}接受邀请并加入</button></>}>
      {inviteLoading ? <div className="loading" role="status"><Loader2 className="spin" size={22} />正在检查邀请…</div> : invite ? <><dl className="workspace-definition"><div><dt>工作空间</dt><dd>{invite.invite.tenantName}</dd></div><div><dt>授予角色</dt><dd>{ROLE_LABEL[invite.invite.role]}</dd></div><div><dt>目标身份</dt><dd className="mono">{invite.invite.targetEmail ?? invite.invite.targetUserId}</dd></div><div><dt>有效期至</dt><dd>{new Date(invite.invite.expiresAt).toLocaleString("zh-CN")}</dd></div></dl><p className={invite.canAccept ? "workspace-permission-note" : "form-error"}><ShieldCheck size={16} />{invite.canAccept ? "邀请与当前登录身份匹配。点击接受后才会加入工作空间。" : "当前登录身份与此邀请不匹配，或邀请已无法使用。请以被邀请的身份登录后再打开链接。"}</p></> : null}
      <div className="workspace-identity"><span>当前用户 ID</span><code>{bootstrap.user.id}</code><button className="icon-btn" aria-label="复制当前用户 ID" onClick={() => void navigator.clipboard.writeText(bootstrap.user.id).then(() => setCopied(true)).catch(() => setInviteError("复制失败，请选中用户 ID 手动复制。"))}>{copied ? <Check size={14} /> : <Copy size={14} />}</button></div>
      {inviteError && <p className="form-error" role="alert">{inviteError}</p>}
    </Dialog>}
  </>;
}
