import type { SqlDatabase, SqlStatement, SqlValue } from "./database";
import {
  TENANT_LIMITS,
  type ApiKeyPrincipal, type MemberRole, type TenantAction, type TenantAuditEvent,
  type TenantContext, type TenantEnvironment, type TenantInvite, type TenantKey,
  type TenantKeyScope, type TenantMember, type TenantPermissions, type TenantPrincipal,
  type TenantRole, type TenantSummary, type TenantUsage, type TrustedIdentity, type UserPrincipal,
} from "./tenant-types";

export * from "./tenant-types";

export class TenantError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = "TenantError";
  }
}

interface UserRow {
  id: string; display_name: string; email: string | null; email_verified: number;
  status: string; personal_tenant_id: string | null;
}
interface TenantRow {
  id: string; slug: string; name: string; storage_scope_id: string; owner_user_id: string;
  personal: number; status: "active" | "suspended" | "deleted"; revision: number;
  created_at: string; updated_at: string; role?: TenantRole;
}
interface InviteRow {
  id: string; tenant_id: string; token_hash: string; role: MemberRole;
  target_user_id: string | null; target_email: string | null; created_by: string;
  status: "pending" | "accepted" | "revoked"; accepted_by: string | null;
  acceptance_id: string | null; expires_at: string; created_at: string; updated_at: string;
}
interface KeyRow {
  id: string; tenant_id: string; service_account_id: string; name: string; prefix: string;
  function_ids: string; environments: string; scopes: string; expires_at: string;
  revoked_at: string | null; created_at: string;
}

const nowIso = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const bad = (message: string, code = "INVALID_REQUEST") => new TenantError(400, code, message);
const denied = () => new TenantError(403, "TENANT_FORBIDDEN", "当前身份没有此工作空间的操作权限。");
const unavailable = () => new TenantError(404, "TENANT_NOT_FOUND", "工作空间不存在或你无权访问。");
const conflict = (message: string, code = "TENANT_CONFLICT") => new TenantError(409, code, message);

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

function secret(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return `${prefix}${btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
}

function stringValue(value: unknown, name: string, max = 120): string {
  if (typeof value !== "string" || value.trim().length < 1 || value.trim().length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw bad(`${name} 必须为 1–${max} 个字符。`);
  }
  return value.trim();
}

function identityValue(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 1024 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw bad(`${name} 无效。`);
  }
  // iss/sub are opaque, case-sensitive identifiers; whitespace is significant too.
  return value;
}

function normalizeEmail(value: unknown): string {
  const email = stringValue(value, "邮箱", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) throw bad("邮箱格式无效。");
  return email;
}

function memberRole(value: unknown): MemberRole {
  if (value !== "admin" && value !== "developer" && value !== "viewer") throw bad("角色必须是 admin、developer 或 viewer。所有权须通过专用转移操作修改。");
  return value;
}

function principalUser(principal: TenantPrincipal): UserPrincipal {
  if (principal.kind !== "user") throw denied();
  return principal;
}

function fromUser(row: UserRow): UserPrincipal {
  if (row.status !== "active" || !row.personal_tenant_id) throw new TenantError(401, "USER_UNAVAILABLE", "用户已停用或尚未完成初始化。");
  return {
    kind: "user", userId: row.id, displayName: row.display_name, email: row.email,
    emailVerified: row.email_verified === 1, personalTenantId: row.personal_tenant_id,
  };
}

export function tenantPermissions(role: TenantRole | null, personal = false): TenantPermissions {
  const developer = role === "developer" || role === "admin" || role === "owner";
  const admin = role === "admin" || role === "owner";
  return {
    canReadFunctions: role !== null, canEditFunctions: developer, canPublish: admin,
    canDebug: developer, canInvokeProduction: admin, canViewLogs: developer,
    canManageMembers: admin, canManageKeys: admin, canManageWorkspace: admin,
    canTransfer: role === "owner" && !personal, canDelete: role === "owner" && !personal,
    canReadTestData: developer, canReadProductionData: admin,
    canWriteTestData: developer, canWriteProductionData: admin, canViewAudit: admin,
  };
}

function tenantSummary(row: TenantRow, role = row.role): TenantSummary {
  if (!role || row.status === "deleted") throw unavailable();
  return {
    id: row.id, slug: row.slug, name: row.name, status: row.status,
    personal: row.personal === 1, role, revision: row.revision,
    createdAt: row.created_at, updatedAt: row.updated_at,
    permissions: tenantPermissions(role, row.personal === 1),
  };
}

/** Resolve a verified issuer+subject. Email is profile data, never an account-link key. */
export async function ensureTenantIdentity(db: SqlDatabase, identity: TrustedIdentity): Promise<UserPrincipal> {
  const issuer = identityValue(identity.issuer, "身份发行方");
  const subject = identityValue(identity.subject, "身份标识");
  const email = identity.email ? normalizeEmail(identity.email) : null;
  const displayName = identity.displayName?.trim() ? stringValue(identity.displayName, "显示名称", 160) : "CloudFn 用户";
  const verified = email !== null && identity.emailVerified === true ? 1 : 0;
  const time = nowIso();
  const existing = await db.first<UserRow>(
    `SELECT u.* FROM tenant_identities i JOIN tenant_users u ON u.id = i.user_id WHERE i.issuer = ? AND i.subject = ?`,
    [issuer, subject],
  );
  if (existing) {
    if (existing.status !== "active") throw new TenantError(401, "USER_UNAVAILABLE", "用户已停用。");
    await db.run(`UPDATE tenant_users SET display_name = ?, email = ?, email_verified = ?, updated_at = ? WHERE id = ? AND status = 'active'`,
      [displayName, email, verified, time, existing.id]);
    return getUserPrincipal(db, existing.id);
  }

  // Deterministic identifiers make concurrent first logins idempotent on both SQLite and D1.
  const identityHash = await digest(JSON.stringify([issuer, subject]));
  const userId = `usr_${identityHash}`;
  const tenantId = `ten_${identityHash}`;
  const storageScopeId = identity.legacyScopeId === undefined
    ? `tenant:${identityHash}`
    : identityValue(identity.legacyScopeId, "兼容存储标识");
  const slug = `personal-${identityHash.slice(0, 24)}`;
  await db.batch([
    { sql: `INSERT INTO tenant_users (id, display_name, email, email_verified, status, personal_tenant_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', NULL, ?, ?) ON CONFLICT(id) DO NOTHING`, params: [userId, displayName, email, verified, time, time] },
    { sql: `INSERT INTO tenant_identities (id, issuer, subject, user_id, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(issuer, subject) DO NOTHING`, params: [`identity_${identityHash}`, issuer, subject, userId, time] },
    { sql: `INSERT INTO tenants (id, slug, name, storage_scope_id, owner_user_id, personal, status, revision, created_at, updated_at)
      SELECT ?, ?, '个人工作空间', ?, ?, 1, 'active', 1, ?, ? WHERE EXISTS
      (SELECT 1 FROM tenant_users WHERE id = ? AND status = 'active') ON CONFLICT(id) DO NOTHING`,
      params: [tenantId, slug, storageScopeId, userId, time, time, userId] },
    { sql: `INSERT INTO tenant_members (tenant_id, user_id, role, status, created_at, updated_at)
      SELECT ?, ?, 'admin', 'active', ?, ? WHERE EXISTS (SELECT 1 FROM tenants WHERE id = ? AND owner_user_id = ?)
      ON CONFLICT(tenant_id, user_id) DO NOTHING`, params: [tenantId, userId, time, time, tenantId, userId] },
    { sql: `UPDATE tenant_users SET personal_tenant_id = ? WHERE id = ? AND personal_tenant_id IS NULL
      AND EXISTS (SELECT 1 FROM tenants WHERE id = ? AND owner_user_id = ? AND storage_scope_id = ?)`,
      params: [tenantId, userId, tenantId, userId, storageScopeId] },
  ]);
  return getUserPrincipal(db, userId);
}

/** Used by opaque self-host sessions; always rereads status rather than trusting cookie claims. */
export async function getUserPrincipal(db: SqlDatabase, userId: string): Promise<UserPrincipal> {
  const row = await db.first<UserRow>(`SELECT * FROM tenant_users WHERE id = ?`, [userId]);
  if (!row) throw new TenantError(401, "USER_UNAVAILABLE", "请重新登录。");
  return fromUser(row);
}

export async function listTenants(db: SqlDatabase, principal: TenantPrincipal): Promise<TenantSummary[]> {
  const user = principalUser(principal);
  const rows = await db.all<TenantRow>(`SELECT t.*, CASE WHEN t.owner_user_id = m.user_id THEN 'owner' ELSE m.role END AS role
    FROM tenants t JOIN tenant_members m ON m.tenant_id = t.id JOIN tenant_users u ON u.id = m.user_id
    WHERE m.user_id = ? AND m.status = 'active' AND u.status = 'active' AND t.status <> 'deleted'
    ORDER BY t.personal DESC, t.created_at, t.id LIMIT 100`, [user.userId]);
  return rows.map(row => tenantSummary(row));
}

const activeKeyQuery = `SELECT k.* FROM tenant_api_keys k
  JOIN tenant_service_accounts sa ON sa.id = k.service_account_id AND sa.tenant_id = k.tenant_id
  JOIN tenants t ON t.id = k.tenant_id
  WHERE k.revoked_at IS NULL AND k.expires_at > ? AND sa.status = 'active' AND t.status = 'active'`;

function keyPrincipal(row: KeyRow): ApiKeyPrincipal {
  return { kind: "api_key", keyId: row.id, serviceAccountId: row.service_account_id,
    tenantId: row.tenant_id, functionIds: JSON.parse(row.function_ids),
    environments: JSON.parse(row.environments), scopes: JSON.parse(row.scopes) };
}

export async function authenticateTenantApiKey(db: SqlDatabase, token: string): Promise<ApiKeyPrincipal> {
  if (!/^cfnk_[A-Za-z0-9_-]{43}$/u.test(token)) throw new TenantError(401, "INVALID_API_KEY", "API Key 无效或已失效。");
  const row = await db.first<KeyRow>(`${activeKeyQuery} AND k.secret_hash = ?`, [nowIso(), await digest(token)]);
  if (!row) throw new TenantError(401, "INVALID_API_KEY", "API Key 无效或已失效。");
  return keyPrincipal(row);
}

function userCan(role: TenantRole, action: TenantAction, environment?: TenantEnvironment): boolean {
  const admin = role === "owner" || role === "admin";
  const developer = admin || role === "developer";
  if (["functions:read", "tenant:read", "members:read"].includes(action)) return true;
  if (action === "tenant:delete" || action === "tenant:transfer") return role === "owner";
  if (["tenant:write", "members:write", "keys:manage", "audit:read", "functions:publish", "functions:delete", "functions:export"].includes(action)) return admin;
  if (action === "functions:write" || action === "functions:test") return developer;
  if (["functions:invoke", "storage:read", "storage:write", "files:read", "files:upload", "files:write", "logs:read"].includes(action)) {
    return environment === "test" ? developer : admin;
  }
  return false;
}

/** Fresh membership/key and tenant status checks are deliberately not cached. */
export async function authorizeTenant(
  db: SqlDatabase, principal: TenantPrincipal, selector: string, action: TenantAction,
  options: { environment?: TenantEnvironment; functionId?: string } = {},
): Promise<TenantContext> {
  let row: TenantRow | null;
  let fresh: TenantPrincipal = principal;
  let role: TenantRole | null = null;
  if (principal.kind === "user") {
    row = await db.first<TenantRow>(`SELECT t.*, CASE WHEN t.owner_user_id = m.user_id THEN 'owner' ELSE m.role END AS role
      FROM tenants t JOIN tenant_members m ON m.tenant_id = t.id JOIN tenant_users u ON u.id = m.user_id
      WHERE (t.id = ? OR t.slug = ?) AND m.user_id = ? AND m.status = 'active' AND u.status = 'active'
      AND (t.status = 'active' OR (t.status = 'suspended' AND t.owner_user_id = m.user_id AND ? IN ('tenant:read','tenant:write')))`,
      [selector, selector, principal.userId, action]);
    if (!row?.role) throw unavailable();
    role = row.role;
    if (!userCan(role, action, options.environment)) throw denied();
    if (row.personal === 1 && (action === "tenant:delete" || action === "tenant:transfer")) {
      throw conflict("个人默认工作空间保留其原有存储映射，不能删除或转移所有权。", "PERSONAL_TENANT_PROTECTED");
    }
  } else {
    const key = await db.first<KeyRow>(`${activeKeyQuery} AND k.id = ? AND k.tenant_id = ? AND k.service_account_id = ?`,
      [nowIso(), principal.keyId, principal.tenantId, principal.serviceAccountId]);
    if (!key) throw new TenantError(401, "INVALID_API_KEY", "API Key 无效或已失效。");
    fresh = keyPrincipal(key);
    row = await db.first<TenantRow>(`SELECT * FROM tenants WHERE (id = ? OR slug = ?) AND id = ? AND status = 'active'`,
      [selector, selector, fresh.tenantId]);
    if (!row) throw unavailable();
    if ((action !== "functions:invoke" && action !== "files:upload" && action !== "files:read")
      || !fresh.scopes.includes(action) || !options.functionId || !fresh.functionIds.includes(options.functionId)
      || !options.environment || !fresh.environments.includes(options.environment)) throw denied();
  }
  if (options.functionId) {
    const fn = await db.first<{ id: string }>(`SELECT id FROM functions WHERE id = ? AND owner_id = ?`, [options.functionId, row.storage_scope_id]);
    if (!fn) throw new TenantError(404, "FUNCTION_NOT_FOUND", "函数不存在或不属于当前工作空间。");
  }
  return {
    tenantId: row.id, tenantSlug: row.slug, storageScopeId: row.storage_scope_id,
    actorId: fresh.kind === "user" ? fresh.userId : fresh.serviceAccountId,
    actorType: fresh.kind === "user" ? "user" : "service_account",
    ...(fresh.kind === "api_key" ? { keyId: fresh.keyId } : {}), role,
    permissions: tenantPermissions(role, row.personal === 1), principal: fresh,
  };
}

// Repeat authorization inside each management write, closing check/write revocation races.
function managerGuard(tenantAlias = "t", ownerOnly = false): string {
  return `${tenantAlias}.status = 'active' AND EXISTS (
    SELECT 1 FROM tenant_members am JOIN tenant_users au ON au.id = am.user_id
    WHERE am.tenant_id = ${tenantAlias}.id AND am.user_id = ? AND am.status = 'active' AND au.status = 'active'
    AND (${tenantAlias}.owner_user_id = am.user_id ${ownerOnly ? "" : "OR am.role = 'admin'"}))`;
}

function auditStatement(
  context: Pick<TenantContext, "tenantId" | "actorId" | "actorType">,
  event: { id?: string; action: string; resourceType: string; resourceId: string; details?: Record<string, unknown> },
  condition = "1 = 1", conditionParams: SqlValue[] = [],
): SqlStatement {
  const details = JSON.stringify(event.details ?? {});
  if (new TextEncoder().encode(details).byteLength > 4096) throw bad("审计事件过大。");
  return {
    sql: `INSERT INTO tenant_audit (id, tenant_id, actor_id, actor_type, action, resource_type, resource_id, details, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${condition}`,
    params: [event.id ?? uuid(), context.tenantId, context.actorId, context.actorType,
      event.action, event.resourceType, event.resourceId, details, nowIso(), ...conditionParams],
  };
}

export async function recordTenantAudit(
  db: SqlDatabase, context: Pick<TenantContext, "tenantId" | "actorId" | "actorType">,
  event: { action: string; resourceType: string; resourceId: string; details?: Record<string, unknown> },
): Promise<void> {
  const statement = auditStatement(context, event);
  await db.run(statement.sql, statement.params);
}

async function auditedMutation(
  db: SqlDatabase, context: Pick<TenantContext, "tenantId" | "actorId" | "actorType">,
  mutation: SqlStatement | SqlStatement[], event: { action: string; resourceType: string; resourceId: string; details?: Record<string, unknown> },
  condition = "changes() > 0", conditionParams: SqlValue[] = [],
): Promise<boolean> {
  const auditId = uuid();
  await db.batch([
    ...(Array.isArray(mutation) ? mutation : [mutation]),
    auditStatement(context, { ...event, id: auditId }, condition, conditionParams),
  ]);
  return (await db.first<{ id: string }>(`SELECT id FROM tenant_audit WHERE id = ?`, [auditId])) !== null;
}

export async function createTenant(db: SqlDatabase, principal: TenantPrincipal, input: { name: unknown; slug?: unknown }): Promise<TenantSummary> {
  const user = principalUser(principal);
  const name = stringValue(input.name, "工作空间名称", 80);
  const id = `ten_${uuid().replaceAll("-", "")}`;
  const slug = input.slug === undefined ? `workspace-${uuid().slice(0, 8)}` : stringValue(input.slug, "工作空间标识", 48).toLowerCase();
  if (!/^[a-z][a-z0-9-]{2,47}$/u.test(slug) || slug.startsWith("personal-")) throw bad("标识须以字母开头，包含 3–48 位小写字母、数字或短横线，且不能以 personal- 开头。");
  const time = nowIso();
  const context = { tenantId: id, actorId: user.userId, actorType: "user" as const };
  const created = await auditedMutation(db, context, [
    { sql: `INSERT INTO tenants (id, slug, name, storage_scope_id, owner_user_id, personal, status, revision, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, 0, 'active', 1, ?, ? WHERE EXISTS (SELECT 1 FROM tenant_users WHERE id = ? AND status = 'active')
      AND (SELECT COUNT(*) FROM tenants WHERE owner_user_id = ? AND status <> 'deleted') < ?
      ON CONFLICT(slug) DO NOTHING`, params: [id, slug, name, `tenant:${uuid()}`, user.userId, time, time, user.userId, user.userId, TENANT_LIMITS.ownedTenants] },
    { sql: `INSERT INTO tenant_members (tenant_id, user_id, role, status, created_at, updated_at)
      SELECT ?, ?, 'admin', 'active', ?, ? WHERE EXISTS (SELECT 1 FROM tenants WHERE id = ? AND owner_user_id = ?)`,
      params: [id, user.userId, time, time, id, user.userId] },
  ], { action: "tenant.created", resourceType: "tenant", resourceId: id, details: { name, slug } });
  if (!created) throw conflict("工作空间标识已被使用、账号已停用，或已达到拥有 10 个工作空间的上限。", "TENANT_CREATE_CONFLICT");
  return getTenantSummary(db, principal, id);
}

export async function getTenantSummary(db: SqlDatabase, principal: TenantPrincipal, selector: string): Promise<TenantSummary> {
  const context = await authorizeTenant(db, principal, selector, "tenant:read");
  const row = await db.first<TenantRow>(`SELECT * FROM tenants WHERE id = ?`, [context.tenantId]);
  if (!row || !context.role) throw unavailable();
  return tenantSummary(row, context.role);
}

export async function updateTenant(db: SqlDatabase, principal: TenantPrincipal, selector: string, input: { name?: unknown; status?: unknown }): Promise<TenantSummary> {
  const context = await authorizeTenant(db, principal, selector, "tenant:write");
  const name = input.name === undefined ? null : stringValue(input.name, "工作空间名称", 80);
  const status = input.status === undefined ? null : input.status;
  if (status !== null && status !== "active" && status !== "suspended") throw bad("状态必须是 active 或 suspended。");
  if (name === null && status === null) throw bad("请提供新的名称或工作空间状态。");
  if (status !== null && context.role !== "owner") throw denied();
  const guard = status === null ? managerGuard() : `t.status IN ('active','suspended') AND t.owner_user_id = ?
    AND EXISTS (SELECT 1 FROM tenant_members m JOIN tenant_users u ON u.id = m.user_id
      WHERE m.tenant_id = t.id AND m.user_id = t.owner_user_id AND m.status = 'active' AND u.status = 'active')`;
  const changed = await auditedMutation(db, context,
    { sql: `UPDATE tenants AS t SET name = COALESCE(?, name), status = COALESCE(?, status), revision = revision + 1, updated_at = ? WHERE t.id = ? AND ${guard}`,
      params: [name, status, nowIso(), context.tenantId, context.actorId] },
    { action: status === null ? "tenant.updated" : "tenant.status_changed", resourceType: "tenant", resourceId: context.tenantId, details: { ...(name === null ? {} : { name }), ...(status === null ? {} : { status }) } });
  if (!changed) throw denied();
  return getTenantSummary(db, principal, context.tenantId);
}

export async function deleteTenant(db: SqlDatabase, principal: TenantPrincipal, selector: string): Promise<void> {
  const context = await authorizeTenant(db, principal, selector, "tenant:delete");
  const time = nowIso();
  const changed = await auditedMutation(db, context,
    { sql: `UPDATE tenants AS t SET status = 'deleted', revision = revision + 1, updated_at = ? WHERE t.id = ? AND t.personal = 0
      AND ${managerGuard("t", true)}
      AND NOT EXISTS (SELECT 1 FROM functions WHERE owner_id = t.storage_scope_id)
      AND NOT EXISTS (SELECT 1 FROM function_data WHERE owner_id = t.storage_scope_id)
      AND NOT EXISTS (SELECT 1 FROM file_objects WHERE owner_id = t.storage_scope_id)
      AND NOT EXISTS (SELECT 1 FROM file_operations WHERE owner_id = t.storage_scope_id AND status NOT IN ('deleted','failed'))
      AND NOT EXISTS (SELECT 1 FROM tenant_execution_leases WHERE tenant_id = t.id AND expires_at > ?)`,
      params: [time, context.tenantId, context.actorId, time] },
    { action: "tenant.deleted", resourceType: "tenant", resourceId: context.tenantId });
  if (!changed) throw conflict("请先清空工作空间中的函数、数据和文件，并等待执行结束。所有者权限也可能已变化。", "TENANT_NOT_EMPTY");
}

export async function transferTenant(db: SqlDatabase, principal: TenantPrincipal, selector: string, targetUserId: string): Promise<TenantSummary> {
  const context = await authorizeTenant(db, principal, selector, "tenant:transfer");
  if (targetUserId === context.actorId) throw bad("新所有者必须是另一名有效成员。");
  const eligibility = `t.id = ? AND t.personal = 0 AND ${managerGuard("t", true)}
      AND EXISTS (SELECT 1 FROM tenant_members nm JOIN tenant_users nu ON nu.id = nm.user_id
        WHERE nm.tenant_id = t.id AND nm.user_id = ? AND nm.status = 'active' AND nu.status = 'active')
      AND (SELECT COUNT(*) FROM tenants WHERE owner_user_id = ? AND status <> 'deleted') < ?`;
  const eligibilityParams: SqlValue[] = [context.tenantId, context.actorId, targetUserId, targetUserId, TENANT_LIMITS.ownedTenants];
  const time = nowIso();
  const changed = await auditedMutation(db, context, [
    // An owner may originally have joined as a viewer/developer. Normalize the
    // relinquishing owner's member role in this same transaction, so repeated
    // transfers consistently leave the former owner as an administrator.
    { sql: `UPDATE tenant_members SET role = 'admin', updated_at = ? WHERE tenant_id = ? AND user_id = ?
      AND EXISTS (SELECT 1 FROM tenants t WHERE ${eligibility})`,
      params: [time, context.tenantId, context.actorId, ...eligibilityParams] },
    { sql: `UPDATE tenants AS t SET owner_user_id = ?, revision = revision + 1, updated_at = ? WHERE ${eligibility}`,
      params: [targetUserId, time, ...eligibilityParams] },
  ],
    { action: "tenant.ownership_transferred", resourceType: "tenant", resourceId: context.tenantId, details: { fromUserId: context.actorId, toUserId: targetUserId } });
  if (!changed) throw conflict("所有权未转移：权限已变化、目标并非有效成员，或目标已达到工作空间上限。", "OWNERSHIP_TRANSFER_CONFLICT");
  return getTenantSummary(db, principal, context.tenantId);
}

export async function listTenantMembers(db: SqlDatabase, principal: TenantPrincipal, selector: string): Promise<TenantMember[]> {
  const context = await authorizeTenant(db, principal, selector, "members:read");
  const rows = await db.all<{ user_id: string; display_name: string; email: string | null; role: TenantRole; status: TenantMember["status"]; created_at: string }>(
    `SELECT m.user_id, u.display_name, u.email, CASE WHEN t.owner_user_id = m.user_id THEN 'owner' ELSE m.role END AS role, m.status, m.created_at
     FROM tenant_members m JOIN tenants t ON t.id = m.tenant_id JOIN tenant_users u ON u.id = m.user_id
     WHERE m.tenant_id = ? AND m.status <> 'removed' ORDER BY CASE WHEN t.owner_user_id = m.user_id THEN 0 ELSE 1 END, m.created_at LIMIT 100`, [context.tenantId]);
  return rows.map(row => ({ userId: row.user_id, displayName: row.display_name,
    email: context.permissions.canManageMembers ? row.email : null, role: row.role, status: row.status, createdAt: row.created_at }));
}

export async function updateTenantMember(db: SqlDatabase, principal: TenantPrincipal, selector: string, targetUserId: string, role: MemberRole): Promise<void> {
  const context = await authorizeTenant(db, principal, selector, "members:write");
  role = memberRole(role);
  const changed = await auditedMutation(db, context,
    { sql: `UPDATE tenant_members AS m SET role = ?, updated_at = ? WHERE m.tenant_id = ? AND m.user_id = ? AND m.status = 'active'
      AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = m.tenant_id AND t.owner_user_id <> m.user_id AND ${managerGuard()}
      AND (t.owner_user_id = ? OR (m.role <> 'admin' AND ? <> 'admin')))`,
      params: [role, nowIso(), context.tenantId, targetUserId, context.actorId, context.actorId, role] },
    { action: "member.role_changed", resourceType: "member", resourceId: targetUserId, details: { role } });
  if (!changed) throw denied();
}

export async function removeTenantMember(db: SqlDatabase, principal: TenantPrincipal, selector: string, targetUserId: string): Promise<void> {
  const context = await authorizeTenant(db, principal, selector, "members:write");
  const changed = await auditedMutation(db, context,
    { sql: `UPDATE tenant_members AS m SET status = 'removed', updated_at = ? WHERE m.tenant_id = ? AND m.user_id = ? AND m.status <> 'removed'
      AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = m.tenant_id AND t.owner_user_id <> m.user_id AND ${managerGuard()}
      AND (t.owner_user_id = ? OR m.role <> 'admin'))`, params: [nowIso(), context.tenantId, targetUserId, context.actorId, context.actorId] },
    { action: "member.removed", resourceType: "member", resourceId: targetUserId });
  if (!changed) throw denied();
}

function inviteDto(row: InviteRow): TenantInvite {
  return { id: row.id, role: row.role, targetUserId: row.target_user_id, targetEmail: row.target_email,
    status: row.status === "pending" && row.expires_at <= nowIso() ? "expired" : row.status,
    expiresAt: row.expires_at, createdAt: row.created_at };
}

export async function listTenantInvites(db: SqlDatabase, principal: TenantPrincipal, selector: string): Promise<TenantInvite[]> {
  const context = await authorizeTenant(db, principal, selector, "members:write");
  const rows = await db.all<InviteRow>(`SELECT * FROM tenant_invites WHERE tenant_id = ?
    ORDER BY CASE WHEN status = 'pending' AND expires_at > ? THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT 100`, [context.tenantId, nowIso()]);
  return rows.map(inviteDto);
}

export async function createTenantInvite(
  db: SqlDatabase, principal: TenantPrincipal, selector: string,
  input: { role: unknown; targetUserId?: unknown; targetEmail?: unknown; expiresInHours?: unknown },
): Promise<{ invite: TenantInvite; token: string }> {
  const context = await authorizeTenant(db, principal, selector, "members:write");
  const role = memberRole(input.role);
  const targetUserId = input.targetUserId ? stringValue(input.targetUserId, "目标用户 ID", 160) : null;
  const targetEmail = input.targetEmail ? normalizeEmail(input.targetEmail) : null;
  if ((targetUserId === null) === (targetEmail === null)) throw bad("必须且只能指定目标用户 ID 或已验证邮箱中的一项。");
  const hours = input.expiresInHours === undefined ? 168 : input.expiresInHours;
  if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 720) throw bad("邀请有效期必须为 1–720 小时。");
  if (targetUserId && !await db.first<{ id: string }>(`SELECT id FROM tenant_users WHERE id = ? AND status = 'active'`, [targetUserId])) {
    throw bad("目标用户尚未登录本服务，或账号已停用。请先让对方登录并复制用户 ID。");
  }
  const token = secret("cfni_");
  const id = uuid();
  const time = nowIso();
  const expiresAt = new Date(Date.now() + hours * 3_600_000).toISOString();
  const created = await auditedMutation(db, context,
    { sql: `INSERT INTO tenant_invites (id, tenant_id, token_hash, role, target_user_id, target_email, created_by, status, expires_at, created_at, updated_at)
      SELECT ?, t.id, ?, ?, ?, ?, ?, 'pending', ?, ?, ? FROM tenants t WHERE t.id = ? AND ${managerGuard()}
      AND (? <> 'admin' OR t.owner_user_id = ?) AND (SELECT COUNT(*) FROM tenant_invites WHERE tenant_id = t.id AND status = 'pending' AND expires_at > ?) < ?`,
      params: [id, await digest(token), role, targetUserId, targetEmail, context.actorId, expiresAt, time, time,
        context.tenantId, context.actorId, role, context.actorId, time, TENANT_LIMITS.pendingInvites] },
    { action: "invite.created", resourceType: "invite", resourceId: id, details: { role, targetUserId, targetEmail, expiresAt } });
  if (!created) throw conflict("邀请未创建：权限已变化或已达到待处理邀请上限。管理员不能邀请其他管理员。", "INVITE_CREATE_CONFLICT");
  const row = await db.first<InviteRow>(`SELECT * FROM tenant_invites WHERE id = ?`, [id]);
  if (!row) throw conflict("邀请未创建。");
  return { invite: inviteDto(row), token };
}

export async function revokeTenantInvite(db: SqlDatabase, principal: TenantPrincipal, selector: string, inviteId: string): Promise<void> {
  const context = await authorizeTenant(db, principal, selector, "members:write");
  const changed = await auditedMutation(db, context,
    { sql: `UPDATE tenant_invites AS i SET status = 'revoked', updated_at = ? WHERE i.id = ? AND i.tenant_id = ? AND i.status = 'pending'
      AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = i.tenant_id AND ${managerGuard()} AND (i.role <> 'admin' OR t.owner_user_id = ?))`,
      params: [nowIso(), inviteId, context.tenantId, context.actorId, context.actorId] },
    { action: "invite.revoked", resourceType: "invite", resourceId: inviteId });
  if (!changed) throw new TenantError(404, "INVITE_UNAVAILABLE", "邀请不存在、已处理或当前身份无权撤销。");
}

function inviterGuard(): string {
  return `EXISTS (SELECT 1 FROM tenant_members im JOIN tenant_users iu ON iu.id = im.user_id
    WHERE im.tenant_id = i.tenant_id AND im.user_id = i.created_by AND im.status = 'active' AND iu.status = 'active'
    AND (t.owner_user_id = im.user_id OR (im.role = 'admin' AND i.role <> 'admin')))`;
}

async function readInviteToken(db: SqlDatabase, token: unknown): Promise<InviteRow> {
  if (typeof token !== "string" || !/^cfni_[A-Za-z0-9_-]{43}$/u.test(token)) throw bad("邀请无效或已失效。", "INVITE_UNAVAILABLE");
  const row = await db.first<InviteRow>(`SELECT i.* FROM tenant_invites i JOIN tenants t ON t.id = i.tenant_id
    WHERE i.token_hash = ? AND i.status = 'pending' AND i.expires_at > ? AND t.status = 'active' AND ${inviterGuard()}`, [await digest(token), nowIso()]);
  if (!row) throw new TenantError(410, "INVITE_UNAVAILABLE", "邀请已使用、已过期、已撤销，或邀请人已失去权限。");
  return row;
}

export async function previewTenantInvite(db: SqlDatabase, principal: TenantPrincipal, token: unknown): Promise<{
  invite: { tenantName: string; tenantSlug: string; role: MemberRole; targetUserId: string | null; targetEmail: string | null; expiresAt: string };
  canAccept: boolean;
}> {
  const user = await getUserPrincipal(db, principalUser(principal).userId);
  const row = await readInviteToken(db, token);
  const tenant = await db.first<TenantRow>(`SELECT * FROM tenants WHERE id = ?`, [row.tenant_id]);
  if (!tenant) throw unavailable();
  return { invite: { tenantName: tenant.name, tenantSlug: tenant.slug, role: row.role,
    targetUserId: row.target_user_id, targetEmail: row.target_email, expiresAt: row.expires_at },
    canAccept: row.target_user_id === user.userId || (row.target_email !== null && user.emailVerified && row.target_email === user.email?.toLowerCase()) };
}

export async function acceptTenantInvite(db: SqlDatabase, principal: TenantPrincipal, token: unknown): Promise<TenantSummary> {
  const user = principalUser(principal);
  const row = await readInviteToken(db, token);
  const acceptanceId = uuid();
  const time = nowIso();
  const context = { tenantId: row.tenant_id, actorId: user.userId, actorType: "user" as const };
  const accepted = await auditedMutation(db, context, [
    { sql: `UPDATE tenant_invites AS i SET status = 'accepted', accepted_by = ?, acceptance_id = ?, updated_at = ?
      WHERE i.id = ? AND i.status = 'pending' AND i.expires_at > ?
      AND EXISTS (SELECT 1 FROM tenant_users u WHERE u.id = ? AND u.status = 'active'
        AND (i.target_user_id = u.id OR (i.target_email = lower(u.email) AND u.email_verified = 1)))
      AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = i.tenant_id AND t.status = 'active' AND ${inviterGuard()})
      AND (EXISTS (SELECT 1 FROM tenant_members WHERE tenant_id = i.tenant_id AND user_id = ? AND status = 'active')
        OR (SELECT COUNT(*) FROM tenant_members WHERE tenant_id = i.tenant_id AND status <> 'removed') < ?)`,
      params: [user.userId, acceptanceId, time, row.id, time, user.userId, user.userId, TENANT_LIMITS.members] },
    { sql: `INSERT INTO tenant_members (tenant_id, user_id, role, status, created_at, updated_at)
      SELECT tenant_id, ?, role, 'active', ?, ? FROM tenant_invites WHERE id = ? AND acceptance_id = ?
      ON CONFLICT(tenant_id, user_id) DO UPDATE SET role = excluded.role, status = 'active', updated_at = excluded.updated_at
      WHERE tenant_members.status <> 'active'`, params: [user.userId, time, time, row.id, acceptanceId] },
  ], { action: "invite.accepted", resourceType: "invite", resourceId: row.id, details: { userId: user.userId, role: row.role } },
  `EXISTS (SELECT 1 FROM tenant_invites WHERE id = ? AND acceptance_id = ?)`, [row.id, acceptanceId]);
  if (!accepted) throw new TenantError(403, "INVITE_NOT_ACCEPTABLE", "当前账号不是邀请目标，邀请已失效，或工作空间成员数已满。");
  return getTenantSummary(db, principal, row.tenant_id);
}

function keyDto(row: KeyRow): TenantKey {
  return { id: row.id, name: row.name, prefix: row.prefix, serviceAccountId: row.service_account_id,
    functionIds: JSON.parse(row.function_ids), environments: JSON.parse(row.environments), scopes: JSON.parse(row.scopes),
    expiresAt: row.expires_at, revokedAt: row.revoked_at, createdAt: row.created_at };
}

export async function listTenantKeys(db: SqlDatabase, principal: TenantPrincipal, selector: string): Promise<TenantKey[]> {
  const context = await authorizeTenant(db, principal, selector, "keys:manage");
  return (await db.all<KeyRow>(`SELECT * FROM tenant_api_keys WHERE tenant_id = ?
    ORDER BY CASE WHEN revoked_at IS NULL AND expires_at > ? THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT 100`, [context.tenantId, nowIso()])).map(keyDto);
}

function stringArray(value: unknown, name: string, maximum: number, allowed?: readonly string[]): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > maximum || value.some(v => typeof v !== "string" || v.length > 160 || (allowed && !allowed.includes(v)))) {
    throw bad(`${name} 必须明确列出 1–${maximum} 个允许值，不能使用通配符。`);
  }
  return [...new Set(value as string[])];
}

export async function createTenantKey(
  db: SqlDatabase, principal: TenantPrincipal, selector: string,
  input: { name: unknown; functionIds: unknown; environments: unknown; scopes: unknown; expiresInDays?: unknown },
): Promise<{ key: TenantKey; token: string }> {
  const context = await authorizeTenant(db, principal, selector, "keys:manage");
  const name = stringValue(input.name, "服务账号名称", 80);
  const functionIds = stringArray(input.functionIds, "函数列表", TENANT_LIMITS.functionsPerKey);
  const environments = stringArray(input.environments, "环境列表", 2, ["test", "production"]) as TenantEnvironment[];
  const scopes = stringArray(input.scopes, "权限列表", 3, ["functions:invoke", "files:upload", "files:read"]) as TenantKeyScope[];
  const days = input.expiresInDays === undefined ? 30 : input.expiresInDays;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) throw bad("API Key 有效期必须为 1–365 天。");
  const id = uuid();
  const serviceAccountId = `sa_${uuid()}`;
  const token = secret("cfnk_");
  const time = nowIso();
  const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
  const functionsJson = JSON.stringify(functionIds);
  const created = await auditedMutation(db, context, [
    { sql: `INSERT INTO tenant_service_accounts (id, tenant_id, name, status, created_by, created_at)
      SELECT ?, t.id, ?, 'active', ?, ? FROM tenants t WHERE t.id = ? AND ${managerGuard()}
      AND (SELECT COUNT(*) FROM tenant_api_keys WHERE tenant_id = t.id AND revoked_at IS NULL AND expires_at > ?) < ?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM functions f WHERE f.id = j.value AND f.owner_id = t.storage_scope_id))`,
      params: [serviceAccountId, name, context.actorId, time, context.tenantId, context.actorId, time, TENANT_LIMITS.activeKeys, functionsJson] },
    { sql: `INSERT INTO tenant_api_keys (id, tenant_id, service_account_id, name, prefix, secret_hash, function_ids, environments, scopes, expires_at, revoked_at, created_by, created_at)
      SELECT ?, tenant_id, id, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ? FROM tenant_service_accounts WHERE id = ?`,
      params: [id, name, `${token.slice(0, 13)}…`, await digest(token), functionsJson, JSON.stringify(environments), JSON.stringify(scopes), expiresAt, context.actorId, time, serviceAccountId] },
  ], { action: "key.created", resourceType: "api_key", resourceId: id, details: { name, functionIds, environments, scopes, expiresAt, serviceAccountId } });
  if (!created) throw conflict("API Key 未创建：函数不属于当前工作空间、权限已变化，或已达到有效 Key 上限。", "KEY_CREATE_CONFLICT");
  const row = await db.first<KeyRow>(`SELECT * FROM tenant_api_keys WHERE id = ?`, [id]);
  if (!row) throw conflict("API Key 未创建。");
  return { key: keyDto(row), token };
}

export async function revokeTenantKey(db: SqlDatabase, principal: TenantPrincipal, selector: string, keyId: string): Promise<void> {
  const context = await authorizeTenant(db, principal, selector, "keys:manage");
  const changed = await auditedMutation(db, context,
    { sql: `UPDATE tenant_api_keys AS k SET revoked_at = ? WHERE k.id = ? AND k.tenant_id = ? AND k.revoked_at IS NULL
      AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = k.tenant_id AND ${managerGuard()})`,
      params: [nowIso(), keyId, context.tenantId, context.actorId] },
    { action: "key.revoked", resourceType: "api_key", resourceId: keyId });
  if (!changed) throw new TenantError(404, "KEY_UNAVAILABLE", "API Key 不存在、已撤销或不属于当前工作空间。");
}

export async function getTenantUsage(db: SqlDatabase, principal: TenantPrincipal, selector: string): Promise<TenantUsage> {
  const context = await authorizeTenant(db, principal, selector, "tenant:read");
  const time = nowIso();
  const row = await db.first<TenantUsage>(`SELECT
    (SELECT COUNT(*) FROM functions WHERE owner_id = ?) AS functions,
    (SELECT COUNT(*) FROM tenant_members WHERE tenant_id = ? AND status <> 'removed') AS members,
    (SELECT COUNT(*) FROM tenant_invites WHERE tenant_id = ? AND status = 'pending' AND expires_at > ?) AS pendingInvites,
    (SELECT COUNT(*) FROM tenant_api_keys WHERE tenant_id = ? AND revoked_at IS NULL AND expires_at > ?) AS activeKeys,
    (SELECT COUNT(*) FROM tenant_execution_leases WHERE tenant_id = ? AND expires_at > ?) AS executions,
    (SELECT COUNT(*) FROM function_data WHERE owner_id = ?) AS jsonKeys,
    (SELECT COALESCE(SUM(bytes), 0) FROM function_data WHERE owner_id = ?) AS jsonBytes,
    (SELECT COUNT(*) FROM file_objects WHERE owner_id = ?) AS fileCount,
    (SELECT COALESCE(SUM(charged_bytes), 0) FROM file_objects WHERE owner_id = ?) AS fileBytes`,
  [context.storageScopeId, context.tenantId, context.tenantId, time, context.tenantId, time,
    context.tenantId, time, context.storageScopeId, context.storageScopeId, context.storageScopeId, context.storageScopeId]);
  if (!row) throw unavailable();
  return row;
}

export async function listTenantAudit(db: SqlDatabase, principal: TenantPrincipal, selector: string): Promise<TenantAuditEvent[]> {
  const context = await authorizeTenant(db, principal, selector, "audit:read");
  const rows = await db.all<{ id: string; action: string; actor_id: string; actor_type: TenantAuditEvent["actorType"]; resource_type: string; resource_id: string; details: string; created_at: string }>(
    `SELECT id, action, actor_id, actor_type, resource_type, resource_id, details, created_at FROM tenant_audit WHERE tenant_id = ? ORDER BY created_at DESC, id DESC LIMIT 100`, [context.tenantId]);
  return rows.map(row => ({ id: row.id, action: row.action, actorId: row.actor_id, actorType: row.actor_type,
    resourceType: row.resource_type, resourceId: row.resource_id, details: JSON.parse(row.details), createdAt: row.created_at }));
}

/** D1/SQLite serialize this INSERT predicate globally; no process-local concurrency counter. */
export async function acquireTenantLease(db: SqlDatabase, input: {
  tenantId: string; leaseId: string; actorId: string; expiresAt: string; maxConcurrent?: number;
}): Promise<boolean> {
  const time = nowIso();
  const expiry = Date.parse(input.expiresAt);
  const maximum = input.maxConcurrent ?? TENANT_LIMITS.concurrentExecutions;
  if (!Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now() + 60_000
    || !Number.isInteger(maximum) || maximum < 1 || maximum > TENANT_LIMITS.concurrentExecutions) throw bad("执行租约参数无效。");
  await db.run(`DELETE FROM tenant_execution_leases WHERE tenant_id = ? AND expires_at <= ?`, [input.tenantId, time]);
  const inserted = await db.run(`INSERT INTO tenant_execution_leases (id, tenant_id, actor_id, acquired_at, expires_at)
      SELECT ?, t.id, ?, ?, ? FROM tenants t WHERE t.id = ? AND t.status = 'active'
      AND (SELECT COUNT(*) FROM tenant_execution_leases WHERE tenant_id = t.id AND expires_at > ?) < ?
      ON CONFLICT(id) DO NOTHING`, [input.leaseId, input.actorId, time, new Date(expiry).toISOString(), input.tenantId, time, maximum]);
  return inserted.changes === 1;
}

export async function releaseTenantLease(db: SqlDatabase, tenantId: string, leaseId: string): Promise<void> {
  await db.run(`DELETE FROM tenant_execution_leases WHERE id = ? AND tenant_id = ?`, [leaseId, tenantId]);
}

async function requestJson(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) throw bad("请求必须包含 JSON 对象。");
  const reader = request.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > 16_384) { await reader.cancel(); throw new TenantError(413, "BODY_TOO_LARGE", "管理请求不能超过 16 KiB。"); }
      chunks.push(result.value);
    }
  } finally { reader.releaseLock(); }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(joined)); } catch { throw bad("请求 JSON 无效。"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw bad("请求必须是 JSON 对象。");
  return value as Record<string, unknown>;
}

function response(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

/** Returns null for business routes, allowing the tenant gateway to handle functions/files/logs. */
export async function handleTenantManagement(request: Request, dependencies: { db: SqlDatabase; principal: TenantPrincipal }): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/u, "");
  const method = request.method;
  const isRoot = path === "/api/tenants";
  const isInvite = path === "/api/tenant-invites/preview" || path === "/api/tenant-invites/accept";
  const match = /^\/api\/tenants\/([^/]+)(?:\/(members|invites|keys|audit|usage|transfer)(?:\/([^/]+))?)?$/u.exec(path);
  if (!isRoot && !isInvite && !match) return null;
  try {
    const { db, principal } = dependencies;
    const user = principalUser(principal);
    if (isRoot && method === "GET") {
      const fresh = await getUserPrincipal(db, user.userId);
      return response({ user: { id: fresh.userId, displayName: fresh.displayName, email: fresh.email,
        emailVerified: fresh.emailVerified, personalTenantId: fresh.personalTenantId },
        tenants: await listTenants(db, fresh), defaultTenantId: fresh.personalTenantId });
    }
    if (isRoot && method === "POST") {
      const body = await requestJson(request);
      return response({ tenant: await createTenant(db, user, { name: body.name, slug: body.slug }) }, 201);
    }
    if (isInvite && method === "POST") {
      const body = await requestJson(request);
      return path.endsWith("/preview") ? response(await previewTenantInvite(db, user, body.token))
        : response({ tenant: await acceptTenantInvite(db, user, body.token) });
    }
    if (match) {
      let selector: string;
      let target: string | undefined;
      try { selector = decodeURIComponent(match[1]); target = match[3] ? decodeURIComponent(match[3]) : undefined; } catch { throw bad("路径编码无效。"); }
      const part = match[2];
      if (!part && method === "GET") return response({ tenant: await getTenantSummary(db, user, selector), limits: TENANT_LIMITS, usage: await getTenantUsage(db, user, selector) });
      if (!part && method === "PATCH") {
        const body = await requestJson(request);
        return response({ tenant: await updateTenant(db, user, selector, { name: body.name, status: body.status }) });
      }
      if (!part && method === "DELETE") { await deleteTenant(db, user, selector); return response({ ok: true }); }
      if (part === "transfer" && !target && method === "POST") return response({ tenant: await transferTenant(db, user, selector, stringValue((await requestJson(request)).userId, "目标用户 ID", 160)) });
      if (part === "members" && !target && method === "GET") return response({ members: await listTenantMembers(db, user, selector) });
      if (part === "members" && target && method === "PATCH") { await updateTenantMember(db, user, selector, target, memberRole((await requestJson(request)).role)); return response({ ok: true }); }
      if (part === "members" && target && method === "DELETE") { await removeTenantMember(db, user, selector, target); return response({ ok: true }); }
      if (part === "invites" && !target && method === "GET") return response({ invites: await listTenantInvites(db, user, selector) });
      if (part === "invites" && !target && method === "POST") {
        const body = await requestJson(request);
        return response(await createTenantInvite(db, user, selector, { role: body.role, targetUserId: body.targetUserId, targetEmail: body.targetEmail, expiresInHours: body.expiresInHours }), 201);
      }
      if (part === "invites" && target && method === "DELETE") { await revokeTenantInvite(db, user, selector, target); return response({ ok: true }); }
      if (part === "keys" && !target && method === "GET") return response({ keys: await listTenantKeys(db, user, selector) });
      if (part === "keys" && !target && method === "POST") {
        const body = await requestJson(request);
        return response(await createTenantKey(db, user, selector, { name: body.name, functionIds: body.functionIds, environments: body.environments, scopes: body.scopes, expiresInDays: body.expiresInDays }), 201);
      }
      if (part === "keys" && target && method === "DELETE") { await revokeTenantKey(db, user, selector, target); return response({ ok: true }); }
      if (part === "audit" && !target && method === "GET") return response({ events: await listTenantAudit(db, user, selector) });
      if (part === "usage" && !target && method === "GET") return response({ limits: TENANT_LIMITS, usage: await getTenantUsage(db, user, selector) });
    }
    return response({ error: "此管理路由不支持该请求方法。", code: "METHOD_NOT_ALLOWED" }, 405);
  } catch (error) {
    if (error instanceof TenantError) return response({ error: error.message, code: error.code }, error.status);
    // Database and unexpected errors must not expose query text, identity details or token material.
    return response({ error: "工作空间操作暂时失败，请稍后重试。", code: "TENANT_OPERATION_FAILED" }, 500);
  }
}
