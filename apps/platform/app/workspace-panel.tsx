"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ArrowRightLeft, Check, Copy, KeyRound, Link2, Loader2, Plus, RefreshCw, Save, ShieldCheck, Trash2, TriangleAlert, Users, X } from "lucide-react";
import type { MemberRole, TenantAuditEvent, TenantInvite, TenantKey, TenantKeyScope, TenantMember, TenantSummary, TenantUsage } from "@cloudfn/contracts/tenancy";
import Dialog from "./console-dialog";
import { errorText, requestJson, ROLE_DESCRIPTION, ROLE_LABEL, tenantApiPath, type TenantBootstrap } from "./tenant-client";
import type { StorageConfirmation, StorageNavigationGuard } from "./storage-panel";

interface Props {
  tenant: TenantSummary; user: TenantBootstrap["user"]; functions: { id: string; name: string; activeVersion: number | null }[];
  mode: "hosted" | "selfhost"; onUpdated: (preferredId?: string) => Promise<void>; onCreate: () => void;
  navigationGuardRef: RefObject<StorageNavigationGuard | null>;
  onConfirm: (value: StorageConfirmation) => void; onNotice: (text: string, error?: boolean) => void;
}
type Page = "overview" | "members" | "keys" | "audit";
type UsageResponse = { limits: Record<string, number>; usage: TenantUsage };
const KEY_SCOPES: { value: TenantKeyScope; label: string; description: string }[] = [
  { value: "functions:invoke", label: "调用已发布函数", description: "执行已发布版本，函数可读写授权环境内的业务数据" },
  { value: "files:upload", label: "上传文件字节", description: "向受控上传会话传输文件" },
  { value: "files:read", label: "读取文件", description: "查看元数据并下载已授权的文件" },
];
function date(value: string) { return new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }); }
function size(value: number) { return value >= 1073741824 ? (value / 1073741824).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " GiB" : value >= 1048576 ? (value / 1048576).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) + " MiB" : value >= 1024 ? (value / 1024).toLocaleString("zh-CN", { maximumFractionDigits: 1 }) + " KiB" : value + " B"; }

export default function WorkspacePanel({ tenant, user, functions, mode, onUpdated, onCreate, navigationGuardRef, onConfirm, onNotice }: Props) {
  const [page, setPage] = useState<Page>("overview");
  const [members, setMembers] = useState<TenantMember[]>([]); const [invites, setInvites] = useState<TenantInvite[]>([]);
  const [keys, setKeys] = useState<TenantKey[]>([]); const [audit, setAudit] = useState<TenantAuditEvent[]>([]);
  const [usage, setUsage] = useState<UsageResponse | null>(null); const [loadedRefresh, setLoadedRefresh] = useState(-1); const [checkedAt, setCheckedAt] = useState(0); const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0); const [busy, setBusy] = useState("");
  const [nameDraft, setName] = useState<string | null>(null); const name = nameDraft ?? tenant.name;
  const loading = loadedRefresh !== refresh;
  const [targetType, setTargetType] = useState<"id" | "email">("id"); const [target, setTarget] = useState(""); const [inviteRole, setInviteRole] = useState<MemberRole>("developer");
  const [keyName, setKeyName] = useState(""); const [keyFunctions, setKeyFunctions] = useState<string[]>([]);
  const [keyScopes, setKeyScopes] = useState<TenantKeyScope[]>(["functions:invoke"]); const [environments, setEnvironments] = useState<("test" | "production")[]>(["production"]);
  const [expiresInDays, setExpiresInDays] = useState(30); const [transferUserId, setTransferUserId] = useState("");
  const [secret, setSecret] = useState<{ kind: "key" | "invite"; value: string; name: string } | null>(null); const [copied, setCopied] = useState(false);
  const pending = useRef(false); const alive = useRef(true); const request = useRef<AbortController | null>(null);
  const permissions = tenant.permissions;
  const roles: MemberRole[] = tenant.role === "owner" ? ["admin", "developer", "viewer"] : ["developer", "viewer"];
  const dirty = name !== tenant.name || !!target.trim() || !!keyName.trim();
  const guard = useCallback((action: () => void) => {
    if (pending.current) { onNotice("工作空间操作正在完成，请稍等。", true); return; }
    if (!dirty) { action(); return; }
    onConfirm({ title: "还有未提交的工作空间编辑", message: "继续后，未保存的名称、邀请对象或密钥表单会被清空。", label: "丢弃编辑并继续", action });
  }, [dirty, onConfirm, onNotice]);
  useEffect(() => { navigationGuardRef.current = guard; return () => { if (navigationGuardRef.current === guard) navigationGuardRef.current = null; }; }, [guard, navigationGuardRef]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; request.current?.abort(); }; }, []);
  useEffect(() => {
    const controller = new AbortController(); request.current?.abort(); request.current = controller;
    const read = <T,>(suffix: string) => requestJson<T>(tenantApiPath(tenant.id, suffix), { signal: controller.signal });
    const jobs = [
      read<UsageResponse>("/usage").then((data) => { if (!controller.signal.aborted) setUsage(data); }),
      ...(tenant.status === "active" ? [read<{ members: TenantMember[] }>("/members").then((data) => { if (!controller.signal.aborted) setMembers(data.members); })] : []),
      ...(tenant.status === "active" && permissions.canManageMembers ? [read<{ invites: TenantInvite[] }>("/invites").then((data) => { if (!controller.signal.aborted) setInvites(data.invites); })] : []),
      ...(tenant.status === "active" && permissions.canManageKeys ? [read<{ keys: TenantKey[] }>("/keys").then((data) => { if (!controller.signal.aborted) { setKeys(data.keys); setCheckedAt(Date.now()); } })] : []),
      ...(tenant.status === "active" && permissions.canViewAudit ? [read<{ events: TenantAuditEvent[] }>("/audit").then((data) => { if (!controller.signal.aborted) setAudit(data.events); })] : []),
    ];
    void Promise.allSettled(jobs).then((results) => {
      if (controller.signal.aborted) return;
      const failures = results.filter((item): item is PromiseRejectedResult => item.status === "rejected");
      if (failures.length) setError(failures.map((item) => errorText(item.reason)).join("；"));
      setLoadedRefresh(refresh);
    });
    return () => controller.abort();
  }, [tenant.id, tenant.status, permissions.canManageMembers, permissions.canManageKeys, permissions.canViewAudit, refresh]);
  useEffect(() => {
    if (!busy && !dirty && !secret) return;
    const handler = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", handler); return () => window.removeEventListener("beforeunload", handler);
  }, [busy, dirty, secret]);
  async function mutate(label: string, suffix: string, method: string, body?: unknown): Promise<Record<string, unknown> | null> {
    if (pending.current) return null;
    pending.current = true; setBusy(label); setError("");
    try {
      const result = await requestJson<Record<string, unknown>>(tenantApiPath(tenant.id, suffix), { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (!alive.current) return null;
      setRefresh((value) => value + 1); return result;
    } catch (cause) { if (alive.current) { setError(errorText(cause)); onNotice(errorText(cause), true); } return null; }
    finally { pending.current = false; if (alive.current) setBusy(""); }
  }
  async function copy(value: string) { try { await navigator.clipboard.writeText(value); setCopied(true); onNotice("已复制。请仅交给指定接收者使用。"); } catch { onNotice("浏览器未允许复制，请选中内容手动复制。", true); } }
  async function rename() { if (!name.trim() || name === tenant.name) return; if (await mutate("rename", "", "PATCH", { name: name.trim() })) { setName(null); onNotice("工作空间名称已更新，访问标识保持固定。"); await onUpdated(); } }
  async function inviteMember() {
    if (!target.trim()) return;
    const result = await mutate("invite", "/invites", "POST", { role: inviteRole, ...(targetType === "id" ? { targetUserId: target.trim() } : { targetEmail: target.trim() }) });
    if (result && typeof result.token === "string") { setSecret({ kind: "invite", name: target.trim(), value: window.location.origin + "/#invite=" + encodeURIComponent(result.token) }); setCopied(false); setTarget(""); }
  }
  function changeRole(member: TenantMember, role: MemberRole) {
    onConfirm({ title: "更改成员角色？", message: "将「" + member.displayName + "」调整为" + ROLE_LABEL[role] + "。新的权限会在后续请求中生效。", label: "确认更改角色", action: async () => { if (await mutate("member:" + member.userId, "/members/" + encodeURIComponent(member.userId), "PATCH", { role })) { onNotice("成员角色已更新。"); await onUpdated(); } } });
  }
  function removeMember(member: TenantMember) {
    onConfirm({ title: "移除成员？", message: "「" + member.displayName + "」将失去当前工作空间的访问权限。工作空间中的函数和数据会保留。", label: "移除成员", danger: true, action: async () => { if (await mutate("member:" + member.userId, "/members/" + encodeURIComponent(member.userId), "DELETE")) onNotice("成员已移除。"); } });
  }
  function revokeInvite(invite: TenantInvite) { onConfirm({ title: "撤销这份邀请？", message: "撤销后，该邀请链接将无法加入工作空间。", label: "撤销邀请", danger: true, action: async () => { if (await mutate("invite:" + invite.id, "/invites/" + encodeURIComponent(invite.id), "DELETE")) onNotice("邀请已撤销。"); } }); }
  async function createKey() {
    if (!keyName.trim() || !keyFunctions.length || !keyScopes.length || !environments.length) return;
    const result = await mutate("key", "/keys", "POST", { name: keyName.trim(), functionIds: keyFunctions, environments, scopes: keyScopes, expiresInDays });
    if (result && typeof result.token === "string") { setSecret({ kind: "key", value: result.token, name: keyName.trim() }); setCopied(false); setKeyName(""); setKeyFunctions([]); }
  }
  function revokeKey(key: TenantKey) { onConfirm({ title: "撤销服务密钥？", message: "密钥「" + key.name + "」的后续请求会被拒绝。依赖它的外部服务需要换用新密钥。", label: "撤销密钥", danger: true, action: async () => { if (await mutate("key:" + key.id, "/keys/" + encodeURIComponent(key.id), "DELETE")) onNotice("服务密钥已撤销。"); } }); }
  function transferOwnership() {
    const member = members.find((item) => item.userId === transferUserId && item.userId !== user.id && item.status === "active");
    if (!member) return;
    onConfirm({ title: "转移工作空间所有权？", message: "「" + member.displayName + "」将成为所有者，你将变为管理员。函数、数据、文件与成员留在此工作空间。", label: "确认转移所有权", danger: true, action: async () => { if (await mutate("transfer", "/transfer", "POST", { userId: member.userId })) { onNotice("所有权已转移。"); await onUpdated(); } } });
  }
  function changeStatus() {
    const suspended = tenant.status === "suspended";
    onConfirm({ title: suspended ? "恢复工作空间？" : "暂停工作空间？", message: suspended ? "恢复后，成员与尚未撤销、尚未到期的服务密钥可按原权限访问业务资源。" : "暂停后，函数调用及业务资源访问会被拒绝。所有者仍可查看概要并恢复工作空间；已有函数、数据和文件会保留。", label: suspended ? "恢复工作空间" : "确认暂停", danger: !suspended, action: async () => { if (await mutate("status", "", "PATCH", { status: suspended ? "active" : "suspended" })) { onNotice(suspended ? "工作空间已恢复。" : "工作空间已暂停。"); await onUpdated(); } } });
  }
  function deleteTenant() { onConfirm({ title: "删除团队工作空间？", message: "将删除「" + tenant.name + "」。服务端仅允许删除已经清空函数、数据和文件的团队空间；个人空间不能删除。", label: "删除空工作空间", danger: true, action: async () => { if (await mutate("delete", "", "DELETE")) { onNotice("团队工作空间已删除。"); await onUpdated(user.personalTenantId); } } }); }
  const keyFormInvalid = !keyName.trim() || !keyFunctions.length || !keyScopes.length || !environments.length;
  const pages = [{ id: "overview", label: "工作空间" }, ...(tenant.status === "active" ? [{ id: "members", label: "成员与邀请" }] : []), ...(tenant.status === "active" && permissions.canManageKeys ? [{ id: "keys", label: "服务密钥" }] : []), ...(tenant.status === "active" && permissions.canViewAudit ? [{ id: "audit", label: "操作审计" }] : [])] as { id: Page; label: string }[];

  return <>
    <div className="page-heading"><div><div className="eyebrow">WORK TOGETHER, WITH CLEAR BOUNDARIES</div><h1>工作空间 <span>Workspace</span></h1><p>管理成员、服务密钥与用量。每个工作空间独立拥有函数和数据。</p></div><button className="btn secondary" onClick={onCreate} disabled={!!busy}><Plus size={16} />新建团队空间</button></div>
    <section className="panel workspace-panel">
      <div className="workspace-summary"><div className="workspace-large-icon"><Users size={24} /></div><div><h2>{tenant.name}<span className="badge neutral">{tenant.personal ? "个人" : "团队"}</span>{tenant.status === "suspended" && <span className="badge failure">已暂停</span>}</h2><p><span className="tag-purple">{ROLE_LABEL[tenant.role]}</span>{ROLE_DESCRIPTION[tenant.role]}</p></div><button className="icon-btn outlined" aria-label="刷新工作空间信息" disabled={loading || !!busy} onClick={() => { setRefresh((value) => value + 1); void onUpdated(); }}><RefreshCw size={16} className={loading ? "spin" : ""} /></button></div>
      <div className="tabs workspace-tabs" role="tablist" aria-label="工作空间管理">{pages.map((item) => <button key={item.id} role="tab" aria-selected={page === item.id} className={page === item.id ? "active" : ""} onClick={() => setPage(item.id)}>{item.label}</button>)}</div>
      {error && <div className="error-banner" role="alert"><TriangleAlert size={17} /><span>{error}</span><button className="icon-btn" aria-label="关闭错误提示" onClick={() => setError("")}><X size={14} /></button></div>}
      {page === "overview" && <div className="workspace-section">
        {tenant.status === "suspended" && <div className="error-banner"><TriangleAlert size={17} /><span>工作空间已暂停。函数调用与资源访问暂不可用，已有内容已保留。所有者可在下方恢复。</span></div>}
        <div className="workspace-identity"><span>当前用户</span><strong>{user.displayName}</strong><code>{user.id}</code><button className="icon-btn" aria-label="复制当前用户 ID" onClick={() => void copy(user.id)}><Copy size={14} /></button></div>
        <p className="workspace-help">把用户 ID 提供给工作空间管理员即可接收定向邀请。{user.emailVerified && user.email ? "当前已验证邮箱：" + user.email + "。" : "当前身份没有可用于邀请校验的已验证邮箱，请使用用户 ID。"}</p>
        <dl className="workspace-definition"><div><dt>工作空间 ID</dt><dd><code>{tenant.id}</code><button className="icon-btn" aria-label="复制工作空间 ID" onClick={() => void copy(tenant.id)}><Copy size={13} /></button></dd></div><div><dt>访问标识</dt><dd><code>{tenant.slug}</code></dd></div><div><dt>函数调用入口</dt><dd><code>/t/{tenant.slug}/f/函数名</code></dd></div><div><dt>隔离范围</dt><dd>工作空间 / 函数 / 测试与生产环境</dd></div></dl>
        {tenant.personal && <p className="workspace-permission-note"><ShieldCheck size={16} />原有函数、数据和文件自动归入此个人工作空间；个人空间保持固定，不支持转移或删除。</p>}
        {tenant.status === "active" && permissions.canManageWorkspace && <form className="workspace-inline-form" onSubmit={(event) => { event.preventDefault(); void rename(); }}><div className="form-field"><label htmlFor="rename-workspace">工作空间名称</label><input id="rename-workspace" value={name} maxLength={100} disabled={!!busy} onChange={(event) => setName(event.target.value)} /></div><button className="btn secondary" disabled={!!busy || !name.trim() || name === tenant.name} type="submit">{busy === "rename" ? <Loader2 size={15} className="spin" /> : <Save size={15} />}保存名称</button></form>}
        <div className="section-intro"><h3>当前用量</h3><p>每个工作空间分别计量；测试与生产环境共享该工作空间的预算。</p></div>
        {usage ? <div className="workspace-usage-grid">{[
          ["云函数", String(usage.usage.functions)], ["成员", usage.usage.members + " / " + usage.limits.members],
          ["JSON 数据", size(usage.usage.jsonBytes) + " / " + size(usage.limits.jsonBytes)], ["JSON 键", usage.usage.jsonKeys + " / " + usage.limits.jsonKeys],
          ["文件占用", size(usage.usage.fileBytes) + " / " + size(usage.limits.fileBytes)], ["文件数量", usage.usage.fileCount + " / " + usage.limits.fileCount],
          ["有效服务密钥", usage.usage.activeKeys + " / " + usage.limits.activeKeys], ["待接受邀请", usage.usage.pendingInvites + " / " + usage.limits.pendingInvites],
        ].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div> : <p className="muted">{loading ? "正在读取用量…" : "用量暂时无法读取，请刷新。"}</p>}
        <div className="workspace-access-note"><ShieldCheck size={19} /><div><strong>{tenant.status === "suspended" ? "工作空间访问已暂停" : mode === "hosted" ? "先通过站点登录，再使用工作空间权限" : "使用已验证的服务身份登录"}</strong><p>{tenant.status === "suspended" ? "暂停期间保留全部内容。所有者恢复工作空间后，成员与服务密钥仍按各自原有权限访问。" : mode === "hosted" ? "当前站点为私密托管部署。被邀请者还需要先取得站点本身的访问资格；工作空间邀请不会自动开放站点。服务 API Key 只负责应用内授权，不能绕过外层站点登录。" : "管理员令牌用于初始管理身份。多人使用需要配置受信任的 OIDC 登录，让每个人拥有独立用户 ID；团队成员共享工作空间，不共享管理员令牌。服务调用使用受限 API Key。"}</p></div></div>
        {tenant.role === "owner" && <section className="workspace-danger"><h3>所有者操作</h3><div className="workspace-delete"><p>{tenant.status === "suspended" ? "恢复此工作空间及原有成员权限。" : "暂停业务访问并保留全部内容，随时可以恢复。"}</p><button className={"btn " + (tenant.status === "suspended" ? "primary" : "secondary")} disabled={!!busy} onClick={changeStatus}><ShieldCheck size={15} />{tenant.status === "suspended" ? "恢复工作空间" : "暂停工作空间"}</button></div>{tenant.status === "active" && permissions.canTransfer && <div className="workspace-transfer"><label htmlFor="transfer-owner">将所有权转给现有成员</label><select id="transfer-owner" disabled={!!busy} value={transferUserId} onChange={(event) => setTransferUserId(event.target.value)}><option value="">选择新的所有者…</option>{members.filter((member) => member.userId !== user.id && member.status === "active").map((member) => <option key={member.userId} value={member.userId}>{member.displayName} · {ROLE_LABEL[member.role]}</option>)}</select><button className="btn secondary" disabled={!transferUserId || !!busy} onClick={transferOwnership}><ArrowRightLeft size={15} />转移所有权</button></div>}{tenant.status === "active" && permissions.canDelete && <div className="workspace-delete"><p>清空函数、数据与文件后，可删除这个团队工作空间。</p><button className="btn danger" disabled={!!busy} onClick={deleteTenant}><Trash2 size={15} />删除空空间</button></div>}</section>}
      </div>}
      {page === "members" && <div className="workspace-section">
        <div className="section-intro"><h3>工作空间成员</h3><p>查看者仅能读取元数据；执行函数属于独立权限，GET 调用也可能修改数据。</p></div>
        <div className="table-scroll"><table className="data-table workspace-table"><thead><tr><th>成员</th><th>角色</th><th>加入时间</th><th>操作</th></tr></thead><tbody>{members.map((member) => { const manageable = permissions.canManageMembers && member.role !== "owner" && member.userId !== user.id && (tenant.role === "owner" || member.role !== "admin"); return <tr key={member.userId}><td><strong>{member.displayName}{member.userId === user.id && <span className="workspace-you">你</span>}</strong><code>{member.userId}</code>{member.email && <small>{member.email}</small>}</td><td>{manageable ? <select aria-label={"调整 " + member.displayName + " 的角色"} value={member.role} disabled={!!busy} onChange={(event) => changeRole(member, event.target.value as MemberRole)}>{roles.map((role) => <option key={role} value={role}>{ROLE_LABEL[role]}</option>)}</select> : <span className="badge neutral">{ROLE_LABEL[member.role]}</span>}</td><td>{date(member.createdAt)}</td><td>{manageable ? <button className="icon-btn danger-hover" aria-label={"移除 " + member.displayName} disabled={!!busy} onClick={() => removeMember(member)}><Trash2 size={15} /></button> : <span className="muted">{member.role === "owner" ? "所有者受保护" : "—"}</span>}</td></tr>; })}</tbody></table></div>
        {!members.length && <p className="muted">{loading ? "正在读取成员…" : "暂无可显示的成员。"}</p>}
        {permissions.canManageMembers && <><form className="workspace-form" onSubmit={(event) => { event.preventDefault(); void inviteMember(); }}><h3><Link2 size={17} />创建定向邀请</h3><p>链接只允许指定用户或已验证邮箱的登录身份接受，不会自动发送消息。</p><div className="workspace-form-row"><div className="form-field"><label htmlFor="invite-target-type">匹配方式</label><select id="invite-target-type" value={targetType} disabled={!!busy} onChange={(event) => { setTargetType(event.target.value as "id" | "email"); setTarget(""); }}><option value="id">用户 ID</option><option value="email">已验证邮箱</option></select></div><div className="form-field grow"><label htmlFor="invite-target">{targetType === "id" ? "受邀用户 ID" : "受邀邮箱"}</label><input id="invite-target" type={targetType === "email" ? "email" : "text"} maxLength={320} autoComplete="off" value={target} disabled={!!busy} onChange={(event) => setTarget(event.target.value)} placeholder={targetType === "id" ? "从对方的工作空间页面复制用户 ID" : "name@example.com"} required /></div><div className="form-field"><label htmlFor="invite-role">授予角色</label><select id="invite-role" value={inviteRole} disabled={!!busy} onChange={(event) => setInviteRole(event.target.value as MemberRole)}>{roles.map((role) => <option key={role} value={role}>{ROLE_LABEL[role]}</option>)}</select></div></div><p className="workspace-help">{ROLE_DESCRIPTION[inviteRole]}。邀请默认 7 天有效。</p><button className="btn primary" disabled={!!busy || !target.trim()} type="submit">{busy === "invite" ? <Loader2 className="spin" size={15} /> : <Plus size={15} />}生成邀请链接</button></form>
        <div className="section-intro"><h3>邀请记录</h3><p>链接仅在创建时展示一次。遗失后可以撤销并重新邀请。</p></div><div className="table-scroll"><table className="data-table workspace-table"><thead><tr><th>邀请对象</th><th>角色</th><th>状态 / 到期时间</th><th /></tr></thead><tbody>{invites.map((item) => <tr key={item.id}><td><code>{item.targetEmail ?? item.targetUserId}</code></td><td>{ROLE_LABEL[item.role]}</td><td><span>{({ pending: "待接受", accepted: "已接受", revoked: "已撤销", expired: "已到期" } as Record<string, string>)[item.status] ?? item.status}</span><small>{date(item.expiresAt)}</small></td><td>{item.status === "pending" && <button className="btn secondary small" disabled={!!busy} onClick={() => revokeInvite(item)}>撤销</button>}</td></tr>)}</tbody></table></div>{!invites.length && <p className="muted">尚未创建邀请。</p>}</>}
      </div>}
      {page === "keys" && permissions.canManageKeys && <div className="workspace-section">
        <div className="section-intro"><h3>服务 API Key</h3><p>为外部服务限定当前工作空间、函数、环境和操作范围。密钥不能登录控制台或修改成员权限。</p></div>
        {mode === "hosted" && <div className="info-note"><ShieldCheck size={16} /><span>私密托管站点仍要求外层站点访问资格。创建应用密钥不会获得匿名公网访问，也不会显示平台访问凭据。</span></div>}
        <div className="table-scroll"><table className="data-table workspace-table"><thead><tr><th>密钥</th><th>范围</th><th>状态 / 到期时间</th><th /></tr></thead><tbody>{keys.map((key) => <tr key={key.id}><td><strong>{key.name}</strong><code>{key.prefix}…</code></td><td><span>{key.functionIds.map((id) => functions.find((fn) => fn.id === id)?.name ?? id).join("、")}</span><small>{key.environments.join(" / ")} · {key.scopes.join(", ")}</small></td><td><span>{key.revokedAt ? "已撤销" : Date.parse(key.expiresAt) <= checkedAt ? "已到期" : "有效"}</span><small>{date(key.expiresAt)}</small></td><td>{!key.revokedAt && <button className="btn secondary small" disabled={!!busy} onClick={() => revokeKey(key)}>撤销</button>}</td></tr>)}</tbody></table></div>{!keys.length && <p className="muted">尚未创建服务密钥。</p>}
        <form className="workspace-form" onSubmit={(event) => { event.preventDefault(); void createKey(); }}><h3><KeyRound size={17} />创建受限密钥</h3><div className="workspace-form-row"><div className="form-field grow"><label htmlFor="service-key-name">密钥名称</label><input id="service-key-name" maxLength={80} value={keyName} disabled={!!busy} onChange={(event) => setKeyName(event.target.value)} placeholder="例如 图片上传服务" required /></div><div className="form-field"><label htmlFor="key-expiry">有效天数</label><input id="key-expiry" type="number" min={1} max={365} value={expiresInDays} disabled={!!busy} onChange={(event) => setExpiresInDays(Number(event.target.value))} required /></div></div>
          <fieldset className="workspace-options"><legend>允许使用的函数（至少一项，最多 50 项）</legend>{functions.length ? functions.map((fn) => <label key={fn.id}><input type="checkbox" checked={keyFunctions.includes(fn.id)} disabled={!!busy || !keyFunctions.includes(fn.id) && keyFunctions.length >= 50} onChange={(event) => setKeyFunctions((values) => event.target.checked ? [...values, fn.id] : values.filter((id) => id !== fn.id))} /><span>{fn.name}<small>{fn.activeVersion === null ? "尚未发布" : "v" + fn.activeVersion}</small></span></label>) : <p>先创建函数，再为它授权服务密钥。</p>}</fieldset>
          <fieldset className="workspace-options inline"><legend>允许的环境</legend>{(["test", "production"] as const).map((environment) => <label key={environment}><input type="checkbox" checked={environments.includes(environment)} disabled={!!busy} onChange={(event) => setEnvironments((values) => event.target.checked ? [...values, environment] : values.filter((value) => value !== environment))} /><span>{environment === "test" ? "测试 Test" : "生产 Production"}</span></label>)}</fieldset>
          <fieldset className="workspace-options"><legend>允许的操作</legend>{KEY_SCOPES.map((scope) => <label key={scope.value}><input type="checkbox" checked={keyScopes.includes(scope.value)} disabled={!!busy} onChange={(event) => setKeyScopes((values) => event.target.checked ? [...values, scope.value] : values.filter((value) => value !== scope.value))} /><span>{scope.label}<small>{scope.description}</small></span></label>)}</fieldset>
          <p className="workspace-help">命名入口 /t/访问标识/f/函数名 固定使用 production。测试执行使用 /api/tenants/工作空间ID/functions/函数ID/invoke?environment=test，只运行已发布版本；服务密钥不能调试或执行草稿。云函数主导上传通常需要 functions:invoke 与 files:upload。</p>
          <button className="btn primary" disabled={!!busy || keyFormInvalid} type="submit">{busy === "key" ? <Loader2 className="spin" size={15} /> : <KeyRound size={15} />}创建并显示密钥</button>
        </form>
      </div>}
      {page === "audit" && permissions.canViewAudit && <div className="workspace-section"><div className="section-intro"><h3>最近的操作审计</h3><p>记录成员、服务密钥和工作空间管理操作。调用执行结果请查看“调用日志”。</p></div><div className="table-scroll"><table className="data-table workspace-table"><thead><tr><th>操作</th><th>操作者</th><th>对象</th><th>时间</th></tr></thead><tbody>{audit.map((event) => <tr key={event.id}><td><code>{event.action}</code></td><td><span>{event.actorType}</span><code>{event.actorId}</code></td><td><span>{event.resourceType}</span><code>{event.resourceId}</code></td><td>{date(event.createdAt)}</td></tr>)}</tbody></table></div>{!audit.length && <p className="muted">{loading ? "正在读取审计记录…" : "尚无可显示的操作记录。"}</p>}</div>}
    </section>
    {secret && <Dialog title={secret.kind === "key" ? "保存这份服务密钥" : "定向邀请已创建"} description={secret.name} onClose={() => setSecret(null)} footer={<><button className="btn secondary" onClick={() => void copy(secret.value)}>{copied ? <Check size={15} /> : <Copy size={15} />}{copied ? "已复制" : secret.kind === "key" ? "复制密钥" : "复制邀请链接"}</button><button className="btn primary" onClick={() => setSecret(null)}>已保存，关闭</button></>}>
      <div className="info-note"><TriangleAlert size={17} /><span>{secret.kind === "key" ? "完整密钥只展示这一次。请保存在服务端密钥管理中，关闭后无法再次查看。" : "邀请链接只展示这一次。请自行交给指定对象；对方需登录匹配身份并明确接受邀请。"}</span></div><label className="sr-only" htmlFor="one-time-secret">{secret.kind === "key" ? "完整 API Key" : "完整邀请链接"}</label><textarea id="one-time-secret" className="workspace-secret" readOnly spellCheck={false} value={secret.value} onFocus={(event) => event.currentTarget.select()} />
      {secret.kind === "key" && <p className="workspace-help">请求头使用 Authorization: Bearer &lt;API Key&gt;。不要将密钥嵌入公开网页、浏览器持久缓存或提交到代码仓库。</p>}
    </Dialog>}
  </>;
}
