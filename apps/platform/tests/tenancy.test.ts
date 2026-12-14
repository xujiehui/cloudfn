import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { migrate, openDatabase, sqliteAdapter } from "../deploy/sqlite";
import type { SqlDatabase } from "../lib/database";
import {
  acceptTenantInvite, acquireTenantLease, authenticateTenantApiKey, authorizeTenant,
  createTenant, createTenantInvite, createTenantKey, deleteTenant, ensureTenantIdentity,
  getTenantSummary, getTenantUsage, handleTenantManagement, listTenantAudit,
  listTenantKeys, listTenantMembers, listTenants, previewTenantInvite, releaseTenantLease,
  removeTenantMember, revokeTenantInvite, revokeTenantKey, TenantError, transferTenant,
  updateTenant, updateTenantMember,
  type MemberRole, type TenantAction, type UserPrincipal,
} from "../lib/tenancy";

function fixture() {
  const sqlite = openDatabase(":memory:");
  migrate(sqlite, resolve("drizzle"));
  return { sqlite, db: sqliteAdapter(sqlite) };
}

const identity = (db: SqlDatabase, subject: string, email?: string, emailVerified = false) =>
  ensureTenantIdentity(db, { issuer: "https://issuer.example.test", subject, displayName: subject, email, emailVerified });

async function join(db: SqlDatabase, owner: UserPrincipal, tenantId: string, user: UserPrincipal, role: MemberRole) {
  const invitation = await createTenantInvite(db, owner, tenantId, { role, targetUserId: user.userId });
  await acceptTenantInvite(db, user, invitation.token);
}

async function fn(db: SqlDatabase, owner: UserPrincipal, tenantId: string, id = crypto.randomUUID()) {
  const context = await authorizeTenant(db, owner, tenantId, "functions:write");
  const time = new Date().toISOString();
  await db.run(`INSERT INTO functions (id, owner_id, name, draft_code, created_at, updated_at)
    VALUES (?, ?, ?, 'export default () => ({ok:true})', ?, ?)`, [id, context.storageScopeId, id, time, time]);
  return id;
}

test("v0.6 identity provisioning is concurrent-idempotent and never links by email or normalized subject", async () => {
  const { sqlite, db } = fixture();
  try {
    const same = await Promise.all(Array.from({ length: 12 }, () => identity(db, "alice", "alice@example.test", true)));
    assert.equal(new Set(same.map(u => u.userId)).size, 1);
    assert.equal((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tenant_users"))?.n, 1);
    assert.equal((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tenants"))?.n, 1);
    assert.equal((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tenant_members"))?.n, 1);
    const otherSubject = await identity(db, "alice ", "alice@example.test", true);
    const otherIssuer = await ensureTenantIdentity(db, { issuer: "https://second.example.test", subject: "alice", email: "alice@example.test", emailVerified: true });
    assert.notEqual(otherSubject.userId, same[0].userId);
    assert.notEqual(otherIssuer.userId, same[0].userId);
    const own = await listTenants(db, same[0]);
    assert.equal(own.length, 1);
    assert.equal(own[0].role, "owner");
    assert.equal(own[0].personal, true);
    assert.equal(own[0].permissions.canTransfer, false);
  } finally { sqlite.close(); }
});

test("v0.6 trusted legacy personal mapping preserves existing JSON/files and old owner guards", async () => {
  const { sqlite, db } = fixture();
  try {
    const time = new Date().toISOString();
    const revision = crypto.randomUUID();
    await db.run("INSERT INTO functions (id,owner_id,name,draft_code,created_at,updated_at) VALUES ('legacy-fn','legacy-site-owner','legacy','code',?,?)", [time, time]);
    await db.run("INSERT INTO function_data (owner_id,function_id,environment,key,value_json,revision,bytes,created_at,updated_at) VALUES ('legacy-site-owner','legacy-fn','production','before','{\"ok\":true}',?,11,?,?)", [revision, time, time]);
    await db.run(`INSERT INTO file_objects (id,owner_id,function_id,environment,object_key,attempt_id,upload_id,name,declared_type,expected_bytes,size,charged_bytes,status,revision,expires_at,created_at,updated_at)
      VALUES ('old-file','legacy-site-owner','legacy-fn','production','legacy/object-key','attempt','upload','before.txt','text/plain',0,0,0,'ready',?,?,?,?)`, [revision, time, time, time]);
    const owner = await ensureTenantIdentity(db, { issuer: "sites", subject: "legacy-site-owner", legacyScopeId: "legacy-site-owner" });
    const context = await authorizeTenant(db, owner, owner.personalTenantId, "storage:read", { environment: "production", functionId: "legacy-fn" });
    assert.equal(context.storageScopeId, "legacy-site-owner");
    assert.deepEqual({ ...await db.first<Record<string, unknown>>("SELECT owner_id, value_json FROM function_data WHERE function_id = 'legacy-fn'") }, { owner_id: "legacy-site-owner", value_json: '{"ok":true}' });
    assert.deepEqual({ ...await db.first<Record<string, unknown>>("SELECT owner_id,object_key FROM file_objects WHERE id = 'old-file'") }, { owner_id: "legacy-site-owner", object_key: "legacy/object-key" });
    await assert.rejects(db.run("UPDATE functions SET owner_id = 'other' WHERE id = 'legacy-fn'"));
    await assert.rejects(db.run("UPDATE file_objects SET owner_id = 'other' WHERE id = 'old-file'"));
    await assert.rejects(db.run("UPDATE tenants SET storage_scope_id = 'other' WHERE id = ?", [owner.personalTenantId]), /tenant_scope_immutable/);
    const separate = await identity(db, "ordinary-oidc");
    assert.notEqual((await authorizeTenant(db, separate, separate.personalTenantId, "tenant:read")).storageScopeId, "legacy-site-owner");
    const bootstrap = await ensureTenantIdentity(db, { issuer: "cloudfn:selfhost", subject: "bootstrap", legacyScopeId: "selfhost-owner" });
    assert.equal((await authorizeTenant(db, bootstrap, bootstrap.personalTenantId, "tenant:read")).storageScopeId, "selfhost-owner");
  } finally { sqlite.close(); }
});

test("v0.6 roles gate drafts, test and production data/logs, and keys cannot get management permissions", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const admin = await identity(db, "admin");
    const developer = await identity(db, "developer");
    const viewer = await identity(db, "viewer");
    const tenant = await createTenant(db, owner, { name: "Team", slug: "role-team" });
    await join(db, owner, tenant.id, admin, "admin");
    await join(db, owner, tenant.id, developer, "developer");
    await join(db, owner, tenant.id, viewer, "viewer");
    const functionId = await fn(db, owner, tenant.id);
    const actions: TenantAction[] = ["functions:read", "functions:write", "functions:publish", "functions:export", "functions:delete", "functions:test", "functions:invoke", "storage:read", "storage:write", "files:read", "files:upload", "files:write", "logs:read", "members:write", "keys:manage", "audit:read"];
    for (const action of actions) {
      await authorizeTenant(db, owner, tenant.id, action, { functionId, environment: "production" });
      await authorizeTenant(db, admin, tenant.id, action, { functionId, environment: "production" });
      if (["functions:read", "functions:write", "functions:test"].includes(action)) await authorizeTenant(db, developer, tenant.id, action, { functionId, environment: "production" });
      else await assert.rejects(authorizeTenant(db, developer, tenant.id, action, { functionId, environment: "production" }), { code: "TENANT_FORBIDDEN" });
      if (action === "functions:read") await authorizeTenant(db, viewer, tenant.id, action, { functionId });
      else await assert.rejects(authorizeTenant(db, viewer, tenant.id, action, { functionId, environment: "test" }), { code: "TENANT_FORBIDDEN" });
    }
    for (const action of ["functions:invoke", "storage:read", "storage:write", "files:read", "files:upload", "logs:read"] as const) {
      await authorizeTenant(db, developer, tenant.id, action, { functionId, environment: "test" });
    }
    await assert.rejects(updateTenantMember(db, admin, tenant.id, developer.userId, "admin"), { code: "TENANT_FORBIDDEN" });
    await assert.rejects(removeTenantMember(db, admin, tenant.id, owner.userId), { code: "TENANT_FORBIDDEN" });
    await assert.rejects(createTenantInvite(db, admin, tenant.id, { role: "admin", targetUserId: viewer.userId }), { code: "INVITE_CREATE_CONFLICT" });
    await updateTenantMember(db, admin, tenant.id, viewer.userId, "developer");
    await removeTenantMember(db, owner, tenant.id, developer.userId);
    await assert.rejects(authorizeTenant(db, developer, tenant.id, "functions:read"), { code: "TENANT_NOT_FOUND" });
    await db.run("UPDATE tenant_users SET status = 'suspended' WHERE id = ?", [admin.userId]);
    await assert.rejects(authorizeTenant(db, admin, tenant.id, "functions:read"), { code: "TENANT_NOT_FOUND" });
  } finally { sqlite.close(); }
});

test("v0.6 cross-tenant function IDs and management IDs never alter the other tenant", async () => {
  const { sqlite, db } = fixture();
  try {
    const alice = await identity(db, "alice");
    const bob = await identity(db, "bob");
    const aliceFn = await fn(db, alice, alice.personalTenantId);
    const bobFn = await fn(db, bob, bob.personalTenantId);
    await assert.rejects(authorizeTenant(db, alice, bob.personalTenantId, "functions:read"), { code: "TENANT_NOT_FOUND" });
    await assert.rejects(authorizeTenant(db, alice, alice.personalTenantId, "functions:write", { functionId: bobFn }), { code: "FUNCTION_NOT_FOUND" });
    const invitation = await createTenantInvite(db, bob, bob.personalTenantId, { role: "viewer", targetUserId: alice.userId });
    await assert.rejects(revokeTenantInvite(db, alice, alice.personalTenantId, invitation.invite.id), { code: "INVITE_UNAVAILABLE" });
    const bobKey = await createTenantKey(db, bob, bob.personalTenantId, { name: "Bob", functionIds: [bobFn], environments: ["production"], scopes: ["functions:invoke"] });
    await assert.rejects(revokeTenantKey(db, alice, alice.personalTenantId, bobKey.key.id), { code: "KEY_UNAVAILABLE" });
    await assert.rejects(createTenantKey(db, alice, alice.personalTenantId, { name: "Foreign", functionIds: [aliceFn, bobFn], environments: ["production"], scopes: ["functions:invoke"] }), { code: "KEY_CREATE_CONFLICT" });
    assert.equal((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tenant_service_accounts WHERE tenant_id = ?", [alice.personalTenantId]))?.n, 0);
  } finally { sqlite.close(); }
});

test("v0.6 invitations are target-bound, require verified email, and are consumed once", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const target = await identity(db, "target", "person@example.test", false);
    const stranger = await identity(db, "stranger", "other@example.test", true);
    const invitation = await createTenantInvite(db, owner, owner.personalTenantId, { role: "developer", targetEmail: "Person@Example.Test" });
    assert.equal((await previewTenantInvite(db, target, invitation.token)).canAccept, false);
    await assert.rejects(acceptTenantInvite(db, target, invitation.token), { code: "INVITE_NOT_ACCEPTABLE" });
    await assert.rejects(acceptTenantInvite(db, stranger, invitation.token), { code: "INVITE_NOT_ACCEPTABLE" });
    const verified = await identity(db, "target", "person@example.test", true);
    assert.equal(verified.userId, target.userId);
    assert.equal((await previewTenantInvite(db, verified, invitation.token)).canAccept, true);
    const results = await Promise.allSettled([acceptTenantInvite(db, verified, invitation.token), acceptTenantInvite(db, verified, invitation.token)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.equal((await listTenantMembers(db, owner, owner.personalTenantId)).filter(m => m.userId === target.userId).length, 1);
    await assert.rejects(acceptTenantInvite(db, verified, invitation.token), { code: "INVITE_UNAVAILABLE" });
    const stored = await db.first<{ token_hash: string }>("SELECT token_hash FROM tenant_invites WHERE id = ?", [invitation.invite.id]);
    assert.equal(stored?.token_hash.length, 64);
    assert.notEqual(stored?.token_hash, invitation.token);
    assert.ok(!JSON.stringify(await listTenantAudit(db, owner, owner.personalTenantId)).includes(invitation.token));
  } finally { sqlite.close(); }
});

test("v0.6 invite issuer authorization is rechecked and existing members are not elevated by replayed invites", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const admin = await identity(db, "admin");
    const target = await identity(db, "target");
    await join(db, owner, owner.personalTenantId, admin, "admin");
    const invitation = await createTenantInvite(db, admin, owner.personalTenantId, { role: "developer", targetUserId: target.userId });
    await removeTenantMember(db, owner, owner.personalTenantId, admin.userId);
    await assert.rejects(acceptTenantInvite(db, target, invitation.token), { code: "INVITE_UNAVAILABLE" });
    await join(db, owner, owner.personalTenantId, target, "viewer");
    const elevate = await createTenantInvite(db, owner, owner.personalTenantId, { role: "admin", targetUserId: target.userId });
    await acceptTenantInvite(db, target, elevate.token);
    assert.equal((await getTenantSummary(db, target, owner.personalTenantId)).role, "viewer");
    const revoked = await createTenantInvite(db, owner, owner.personalTenantId, { role: "viewer", targetUserId: admin.userId });
    await revokeTenantInvite(db, owner, owner.personalTenantId, revoked.invite.id);
    await assert.rejects(acceptTenantInvite(db, admin, revoked.token), { code: "INVITE_UNAVAILABLE" });
  } finally { sqlite.close(); }
});

test("v0.6 scoped API keys are hash-only, never debug/admin capable, and revocation is fresh", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const functionId = await fn(db, owner, owner.personalTenantId);
    const otherFn = await fn(db, owner, owner.personalTenantId);
    const issued = await createTenantKey(db, owner, owner.personalTenantId, { name: "Uploader", functionIds: [functionId], environments: ["test"], scopes: ["functions:invoke", "files:upload"] });
    const key = await authenticateTenantApiKey(db, issued.token);
    await authorizeTenant(db, key, owner.personalTenantId, "functions:invoke", { functionId, environment: "test" });
    await authorizeTenant(db, key, owner.personalTenantId, "files:upload", { functionId, environment: "test" });
    for (const action of ["functions:test", "functions:read", "functions:write", "members:write", "keys:manage", "logs:read", "files:read", "files:write"] as const) {
      await assert.rejects(authorizeTenant(db, key, owner.personalTenantId, action, { functionId, environment: "test" }), { code: "TENANT_FORBIDDEN" });
    }
    await assert.rejects(authorizeTenant(db, key, owner.personalTenantId, "functions:invoke", { functionId, environment: "production" }), { code: "TENANT_FORBIDDEN" });
    await assert.rejects(authorizeTenant(db, key, owner.personalTenantId, "functions:invoke", { functionId: otherFn, environment: "test" }), { code: "TENANT_FORBIDDEN" });
    const stored = await db.first<Record<string, unknown>>("SELECT * FROM tenant_api_keys WHERE id = ?", [issued.key.id]);
    assert.equal(String(stored?.secret_hash).length, 64);
    assert.ok(!JSON.stringify(stored).includes(issued.token));
    assert.ok(!JSON.stringify(await listTenantKeys(db, owner, owner.personalTenantId)).includes(String(stored?.secret_hash)));
    assert.ok(!JSON.stringify(await listTenantAudit(db, owner, owner.personalTenantId)).includes(issued.token));
    const forgedCached = { ...key, environments: ["production" as const], scopes: ["files:read" as const], functionIds: [otherFn] };
    await assert.rejects(authorizeTenant(db, forgedCached, owner.personalTenantId, "files:read", { functionId: otherFn, environment: "production" }), { code: "TENANT_FORBIDDEN" });
    await revokeTenantKey(db, owner, owner.personalTenantId, issued.key.id);
    await assert.rejects(authenticateTenantApiKey(db, issued.token), { code: "INVALID_API_KEY" });
    await assert.rejects(authorizeTenant(db, key, owner.personalTenantId, "files:upload", { functionId, environment: "test" }), { code: "INVALID_API_KEY" });
    await assert.rejects(db.run("UPDATE tenant_api_keys SET revoked_at = NULL WHERE id = ?", [issued.key.id]), /tenant_key_immutable/);
  } finally { sqlite.close(); }
});

test("v0.6 expired credentials are rejected and an administrator invite dies when its issuer loses ownership", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const successor = await identity(db, "successor");
    const target = await identity(db, "target");
    const team = await createTenant(db, owner, { name: "Expiry", slug: "expiry-team" });
    await join(db, owner, team.id, successor, "developer");
    const invitation = await createTenantInvite(db, owner, team.id, { role: "admin", targetUserId: target.userId });
    await transferTenant(db, owner, team.id, successor.userId);
    await assert.rejects(acceptTenantInvite(db, target, invitation.token), { code: "INVITE_UNAVAILABLE" });

    const sha = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), byte => byte.toString(16).padStart(2, "0")).join("");
    const time = new Date().toISOString();
    const old = "2000-01-01T00:00:00.000Z";
    const inviteToken = `cfni_${"A".repeat(43)}`;
    await db.run(`INSERT INTO tenant_invites (id,tenant_id,token_hash,role,target_user_id,created_by,status,expires_at,created_at,updated_at)
      VALUES ('expired-invite',?,?,'viewer',?,?,'pending',?,?,?)`, [owner.personalTenantId, await sha(inviteToken), target.userId, owner.userId, old, time, time]);
    await assert.rejects(previewTenantInvite(db, target, inviteToken), { code: "INVITE_UNAVAILABLE" });
    await assert.rejects(acceptTenantInvite(db, target, inviteToken), { code: "INVITE_UNAVAILABLE" });

    const functionId = await fn(db, owner, owner.personalTenantId);
    const keyToken = `cfnk_${"B".repeat(43)}`;
    await db.run("INSERT INTO tenant_service_accounts (id,tenant_id,name,status,created_by,created_at) VALUES ('expired-sa',?,'Expired','active',?,?)", [owner.personalTenantId, owner.userId, time]);
    await db.run(`INSERT INTO tenant_api_keys (id,tenant_id,service_account_id,name,prefix,secret_hash,function_ids,environments,scopes,expires_at,created_by,created_at)
      VALUES ('expired-key',?,'expired-sa','Expired','cfnk_B',?,?, '["production"]','["functions:invoke"]',?,?,?)`,
      [owner.personalTenantId, await sha(keyToken), JSON.stringify([functionId]), old, owner.userId, time]);
    await assert.rejects(authenticateTenantApiKey(db, keyToken), { code: "INVALID_API_KEY" });
    await assert.rejects(authorizeTenant(db, { kind: "api_key", keyId: "expired-key", tenantId: owner.personalTenantId, serviceAccountId: "expired-sa", functionIds: [functionId], environments: ["production"], scopes: ["functions:invoke"] }, owner.personalTenantId, "functions:invoke", { functionId, environment: "production" }), { code: "INVALID_API_KEY" });
  } finally { sqlite.close(); }
});

test("v0.6 ownership transfers are atomic, owner membership is protected, and personal mappings persist", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const next = await identity(db, "next");
    const rival = await identity(db, "rival");
    const team = await createTenant(db, owner, { name: "Transfer", slug: "transfer-team" });
    await join(db, owner, team.id, next, "developer");
    await join(db, owner, team.id, rival, "admin");
    const results = await Promise.allSettled([transferTenant(db, owner, team.id, next.userId), transferTenant(db, owner, team.id, rival.userId)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    const members = await listTenantMembers(db, owner, team.id);
    assert.equal(members.filter(m => m.role === "owner").length, 1);
    const newOwnerId = members.find(m => m.role === "owner")!.userId;
    assert.notEqual(newOwnerId, owner.userId);
    await assert.rejects(removeTenantMember(db, owner, team.id, newOwnerId), { code: "TENANT_FORBIDDEN" });
    await assert.rejects(db.run("UPDATE tenant_members SET status = 'removed' WHERE tenant_id = ? AND user_id = ?", [team.id, newOwnerId]), /tenant_owner_protected/);
    await assert.rejects(db.run("DELETE FROM tenant_members WHERE tenant_id = ? AND user_id = ?", [team.id, newOwnerId]), /tenant_owner_protected/);
    const currentOwner = newOwnerId === next.userId ? next : rival;
    const transferredBack = await transferTenant(db, currentOwner, team.id, owner.userId);
    assert.equal(transferredBack.role, "admin", "A former developer/viewer owner becomes admin after relinquishing ownership");
    assert.equal((await getTenantSummary(db, owner, team.id)).role, "owner");
    await assert.rejects(transferTenant(db, owner, owner.personalTenantId, next.userId), { code: "PERSONAL_TENANT_PROTECTED" });
    await assert.rejects(deleteTenant(db, owner, owner.personalTenantId), { code: "PERSONAL_TENANT_PROTECTED" });
  } finally { sqlite.close(); }
});

test("v0.6 owners can suspend and restore a tenant while member and API key access stays denied", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const admin = await identity(db, "admin");
    const team = await createTenant(db, owner, { name: "Suspend", slug: "suspend-team" });
    await join(db, owner, team.id, admin, "admin");
    const functionId = await fn(db, owner, team.id);
    const issued = await createTenantKey(db, owner, team.id, { name: "key", functionIds: [functionId], environments: ["production"], scopes: ["functions:invoke"] });
    await assert.rejects(updateTenant(db, admin, team.id, { status: "suspended" }), { code: "TENANT_FORBIDDEN" });
    await updateTenant(db, owner, team.id, { status: "suspended" });
    assert.equal((await getTenantSummary(db, owner, team.id)).status, "suspended");
    await assert.rejects(authorizeTenant(db, owner, team.id, "functions:read"), { code: "TENANT_NOT_FOUND" });
    await assert.rejects(authorizeTenant(db, admin, team.id, "tenant:read"), { code: "TENANT_NOT_FOUND" });
    await assert.rejects(authenticateTenantApiKey(db, issued.token), { code: "INVALID_API_KEY" });
    await updateTenant(db, owner, team.id, { status: "active" });
    await authorizeTenant(db, admin, team.id, "functions:read");
    await authenticateTenantApiKey(db, issued.token);
  } finally { sqlite.close(); }
});

test("v0.6 workspace allocation is capped atomically across concurrent creation", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => createTenant(db, owner, { name: `Team ${i}`, slug: `quota-team-${i}` })));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 9);
    assert.equal((await listTenants(db, owner)).length, 10);
    assert.equal((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tenants"))?.n, 10);
    assert.equal((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tenant_audit WHERE action = 'tenant.created'"))?.n, 9);
  } finally { sqlite.close(); }
});

test("v0.6 invitation and key allocations have atomic limits without orphan service accounts", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const target = await identity(db, "target");
    const functionId = await fn(db, owner, owner.personalTenantId);
    const inviteResults = await Promise.allSettled(Array.from({ length: 105 }, () => createTenantInvite(db, owner, owner.personalTenantId, { role: "viewer", targetUserId: target.userId })));
    assert.equal(inviteResults.filter(r => r.status === "fulfilled").length, 100);
    const keyResults = await Promise.allSettled(Array.from({ length: 105 }, (_, i) => createTenantKey(db, owner, owner.personalTenantId, { name: `Key ${i}`, functionIds: [functionId], environments: ["production"], scopes: ["functions:invoke"] })));
    assert.equal(keyResults.filter(r => r.status === "fulfilled").length, 100);
    assert.equal((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tenant_service_accounts WHERE tenant_id = ?", [owner.personalTenantId]))?.n, 100);
    const usage = await getTenantUsage(db, owner, owner.personalTenantId);
    assert.equal(usage.pendingInvites, 100);
    assert.equal(usage.activeKeys, 100);
  } finally { sqlite.close(); }
});

test("v0.6 member admission respects the last slot under concurrent invitation acceptance", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const first = await identity(db, "first");
    const second = await identity(db, "second");
    const time = new Date().toISOString();
    const seed = sqlite.prepare("INSERT INTO tenant_users (id,display_name,status,created_at,updated_at) VALUES (?,?,'active',?,?)");
    const member = sqlite.prepare("INSERT INTO tenant_members (tenant_id,user_id,role,status,created_at,updated_at) VALUES (?,?,'viewer','active',?,?)");
    for (let i = 0; i < 98; i++) { seed.run(`seed-${i}`, `Seed ${i}`, time, time); member.run(owner.personalTenantId, `seed-${i}`, time, time); }
    const one = await createTenantInvite(db, owner, owner.personalTenantId, { role: "viewer", targetUserId: first.userId });
    const two = await createTenantInvite(db, owner, owner.personalTenantId, { role: "viewer", targetUserId: second.userId });
    const results = await Promise.allSettled([acceptTenantInvite(db, first, one.token), acceptTenantInvite(db, second, two.token)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.equal((await getTenantUsage(db, owner, owner.personalTenantId)).members, 100);
  } finally { sqlite.close(); }
});

test("v0.6 durable execution admission is per tenant, non-reentrant, bounded and scoped on release", async () => {
  const { sqlite, db } = fixture();
  try {
    const alice = await identity(db, "alice");
    const bob = await identity(db, "bob");
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    const grants = await Promise.all(Array.from({ length: 20 }, (_, i) => acquireTenantLease(db, { tenantId: alice.personalTenantId, actorId: alice.userId, leaseId: `lease-${i}`, expiresAt })));
    assert.equal(grants.filter(Boolean).length, 2);
    assert.equal(await acquireTenantLease(db, { tenantId: alice.personalTenantId, actorId: alice.userId, leaseId: "lease-0", expiresAt }), false);
    assert.equal(await acquireTenantLease(db, { tenantId: bob.personalTenantId, actorId: bob.userId, leaseId: "bob", expiresAt }), true);
    await releaseTenantLease(db, bob.personalTenantId, "lease-0");
    assert.equal((await getTenantUsage(db, alice, alice.personalTenantId)).executions, 2);
    await releaseTenantLease(db, alice.personalTenantId, "lease-0");
    assert.equal(await acquireTenantLease(db, { tenantId: alice.personalTenantId, actorId: alice.userId, leaseId: "replacement", expiresAt }), true);
    await db.run("UPDATE tenant_execution_leases SET expires_at = '2000-01-01T00:00:00.000Z' WHERE tenant_id = ?", [alice.personalTenantId]);
    assert.equal(await acquireTenantLease(db, { tenantId: alice.personalTenantId, actorId: alice.userId, leaseId: "after-crash", expiresAt }), true);
    assert.equal((await getTenantUsage(db, alice, alice.personalTenantId)).executions, 1);
    await assert.rejects(acquireTenantLease(db, { tenantId: alice.personalTenantId, actorId: alice.userId, leaseId: "unbounded", expiresAt, maxConcurrent: 3 }), TenantError);
  } finally { sqlite.close(); }
});

test("v0.6 empty tenant deletion revokes access without removing or relabeling data", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const empty = await createTenant(db, owner, { name: "Empty", slug: "empty-tenant" });
    const populated = await createTenant(db, owner, { name: "Data", slug: "data-tenant" });
    await fn(db, owner, populated.id);
    await assert.rejects(deleteTenant(db, owner, populated.id), { code: "TENANT_NOT_EMPTY" });
    await deleteTenant(db, owner, empty.id);
    await assert.rejects(authorizeTenant(db, owner, empty.id, "tenant:read"), { code: "TENANT_NOT_FOUND" });
    assert.equal((await listTenants(db, owner)).some(t => t.id === empty.id), false);
    assert.equal((await db.first<{ status: string }>("SELECT status FROM tenants WHERE id = ?", [empty.id]))?.status, "deleted");
    assert.equal((await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tenant_audit WHERE tenant_id = ? AND action = 'tenant.deleted'", [empty.id]))?.n, 1);
  } finally { sqlite.close(); }
});

test("v0.6 administrative writes and audit records roll back together", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const team = await createTenant(db, owner, { name: "Before", slug: "audit-atomic" });
    sqlite.exec("CREATE TRIGGER test_audit_fault BEFORE INSERT ON tenant_audit WHEN NEW.action = 'tenant.updated' BEGIN SELECT RAISE(ABORT, 'audit_failed'); END");
    await assert.rejects(updateTenant(db, owner, team.id, { name: "After" }), /audit_failed/);
    assert.equal((await getTenantSummary(db, owner, team.id)).name, "Before");
  } finally { sqlite.close(); }
});

test("v0.6 HTTP management contract rejects malformed/oversized bodies and never accepts client scope assignment", async () => {
  const { sqlite, db } = fixture();
  try {
    const owner = await identity(db, "owner");
    const request = (path: string, method = "GET", body?: string) => new Request(`https://cloudfn.example.test${path}`, { method, ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/json" } }) });
    const bootstrap = await handleTenantManagement(request("/api/tenants"), { db, principal: owner });
    assert.equal(bootstrap?.status, 200);
    assert.equal((await bootstrap!.json() as { user: { id: string } }).user.id, owner.userId);
    const created = await handleTenantManagement(request("/api/tenants", "POST", JSON.stringify({ name: "Safe", slug: "safe-team", legacyScopeId: "another-owner", storageScopeId: "another-owner", ownerUserId: "another-user" })), { db, principal: owner });
    assert.equal(created?.status, 201);
    const createdBody = await created!.json() as { tenant: { id: string } };
    const context = await authorizeTenant(db, owner, createdBody.tenant.id, "tenant:read");
    assert.notEqual(context.storageScopeId, "another-owner");
    assert.equal((await handleTenantManagement(request("/api/tenants", "POST", "{"), { db, principal: owner }))?.status, 400);
    assert.equal((await handleTenantManagement(request("/api/tenants", "POST", JSON.stringify({ name: "x".repeat(20_000) })), { db, principal: owner }))?.status, 413);
    assert.equal(await handleTenantManagement(request(`/api/tenants/${owner.personalTenantId}/functions`), { db, principal: owner }), null);
    assert.equal((await handleTenantManagement(request(`/api/tenants/${owner.personalTenantId}/members`, "POST", "{}"), { db, principal: owner }))?.status, 405);
  } finally { sqlite.close(); }
});
