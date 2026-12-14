import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { openDatabase, migrate, sqliteAdapter } from "../deploy/sqlite";
import { executeSandbox, validateSandboxCode } from "../lib/sandbox-core";
import { handleTenantService, type TenantGatewayDependencies } from "../lib/tenant-gateway";
import { acceptTenantInvite, createTenant, createTenantInvite, createTenantKey, ensureTenantIdentity, removeTenantMember, revokeTenantKey } from "../lib/tenancy";
import type { TenantRole, UserPrincipal } from "../lib/tenant-types";
import type { FileObjectStore, FileObjectInfo, FilePutOptions, StoredFileObject } from "../lib/file-store";
import type { SandboxCapabilities } from "../lib/storage-types";
import type { SandboxResult } from "../lib/sandbox-types";
import { ExecutionScheduler } from "../lib/execution-scheduler";

const QuickJS = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
const stream = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
class MemoryStore implements FileObjectStore {
  readonly kind = "test" as const;
  readonly objects = new Map<string, { bytes: Uint8Array; sealed: boolean }>();
  async putNew(key: string, body: ReadableStream<Uint8Array>, options: FilePutOptions): Promise<FileObjectInfo> {
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    assert.equal(bytes.length, options.size);
    assert.equal(this.objects.has(key), false);
    this.objects.set(key, { bytes, sealed: false }); return { size: bytes.length, etag: "test" };
  }
  async head(key: string): Promise<FileObjectInfo | null> { const item = this.objects.get(key); return item ? { size: item.bytes.length, sealed: item.sealed, etag: "test" } : null; }
  async get(key: string): Promise<StoredFileObject | null> { const item = this.objects.get(key); return item && !item.sealed ? { size: item.bytes.length, body: stream(item.bytes), etag: "test" } : null; }
  async delete(key: string): Promise<void> { this.objects.delete(key); }
  async seal(key: string): Promise<FileObjectInfo> { if (!this.objects.has(key)) this.objects.set(key, { bytes: new Uint8Array(), sealed: true }); return (await this.head(key))!; }
}
const deferred = <T = void>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };
const healthy: SandboxResult = { success: true, output: "ok", durationMs: 0, logs: [], logsTruncated: false };

async function fixture() {
  const sqlite = openDatabase(":memory:");
  migrate(sqlite, resolve("drizzle"));
  const db = sqliteAdapter(sqlite);
  const alice = await ensureTenantIdentity(db, { issuer: "test:trusted", subject: "alice", legacyScopeId: "legacy-alice" });
  const bob = await ensureTenantIdentity(db, { issuer: "test:trusted", subject: "bob" });
  const developer = await ensureTenantIdentity(db, { issuer: "test:trusted", subject: "developer" });
  const viewer = await ensureTenantIdentity(db, { issuer: "test:trusted", subject: "viewer" });
  const team = await createTenant(db, alice, { name: "Team", slug: "team-alpha" });
  const other = await createTenant(db, alice, { name: "Other", slug: "team-other" });
  async function join(principal: UserPrincipal, role: Exclude<TenantRole, "owner">) {
    const invitation = await createTenantInvite(db, alice, team.id, { targetUserId: principal.userId, role });
    await acceptTenantInvite(db, principal, invitation.token);
  }
  await join(developer, "developer"); await join(viewer, "viewer");
  const deps: TenantGatewayDependencies = { db, principal: alice, deploymentMode: "selfhost", fileStore: new MemoryStore(),
    execute: (input, capabilities, options) => executeSandbox(QuickJS, input, capabilities, options),
    validate: (code, options) => validateSandboxCode(QuickJS, code, options),
  };
  async function call(path: string, options: { method?: string; body?: unknown; bytes?: Uint8Array; principal?: UserPrincipal | null; token?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}) {
    const response = await handleTenantService(new Request("https://cloudfn.test" + path, {
      method: options.method ?? "GET",
      signal: options.signal,
      headers: { ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...(options.token ? { authorization: "Bearer " + options.token } : {}), ...options.headers },
      ...(options.bytes ? { body: options.bytes as BodyInit } : options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }), { ...deps, principal: options.principal === null ? undefined : options.principal ?? alice });
    const text = await response.text();
    let body: any;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, headers: response.headers, body };
  }
  async function fn(tenantId = team.id, name = "hello", code = 'export function handler(e,c){ console.log(c.environment); return {environment:c.environment,version:c.version,marker:"published",path:e.path}; }') {
    const prefix = `/api/tenants/${tenantId}/functions`;
    const created = await call(prefix, { method: "POST", body: { name, code } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.function.id as string;
    const published = await call(`${prefix}/${id}/publish`, { method: "POST", body: {} });
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return { id, path: `${prefix}/${id}` };
  }
  return { sqlite, db, deps, alice, bob, developer, viewer, team, other, call, fn };
}

test("legacy aliases stay personal and forged tenant selectors never change the trusted namespace", async () => {
  const f = await fixture();
  try {
    const personal = await f.fn(f.alice.personalTenantId, "shared-name", 'export function handler(){return "personal"}');
    const team = await f.fn(f.team.id, "shared-name", 'export function handler(){return "team"}');
    assert.equal((await f.call("/f/shared-name?tenantId=" + f.team.id, { headers: { cookie: "selectedTenant=" + f.team.id } })).body, "personal");
    assert.equal((await f.call(`/t/${f.team.slug}/f/shared-name`)).body, "team");
    assert.equal((await f.call("/api/functions")).body.functions[0].id, personal.id);
    assert.equal((await f.call(`/api/functions/${team.id}`)).status, 404);
    const row = await f.db.first<{ owner: string }>("SELECT owner_id AS owner FROM functions WHERE id=?", [personal.id]);
    assert.equal(row?.owner, "legacy-alice", "legacy data is mapped, not relabeled");
    for (const path of [team.path, `/api/tenants/${f.team.id}/functions`, `/api/tenants/${f.team.id}/logs`, `/api/tenants/${f.team.id}/export`, team.path + "/storage", team.path + "/files?environment=test"]) {
      assert.equal((await f.call(path, { principal: f.bob })).status, 404, path);
    }
    const deniedName = await f.call(`/t/${f.team.slug}/f/shared-name`, { principal: f.bob });
    const missingName = await f.call(`/t/${f.team.slug}/f/absent-name`, { principal: f.bob });
    assert.equal(deniedName.status, 404); assert.deepEqual(deniedName.body, missingName.body, "an outsider cannot distinguish existing private names from missing names");
    assert.equal((await f.call(team.path.replace(f.team.id, f.other.id))).status, 404);
    const forged = await f.call(team.path + "/test", { method: "POST", body: { code: 'export async function handler(e,c){return await c.storage.set("safe",e)}', event: { ownerId: "legacy-alice", tenantId: f.other.id, environment: "production" } } });
    assert.equal(forged.body.invocation.status, "success");
    const stored = await f.db.first<{ ownerId: string; environment: string }>("SELECT owner_id AS ownerId,environment FROM function_data WHERE function_id=?", [team.id]);
    const scope = await f.db.first<{ id: string }>("SELECT storage_scope_id AS id FROM tenants WHERE id=?", [f.team.id]);
    assert.deepEqual({ ...stored }, { ownerId: scope?.id, environment: "test" });
    assert.equal(forged.body.invocation.tenantId, f.team.id);
    assert.equal(forged.body.invocation.actorId, f.alice.userId);
  } finally { f.sqlite.close(); }
});

test("gateway queues without a lease, expires/cancels without guest execution and reports complete gateway counters", async () => {
  const f = await fixture();
  const scheduler = new ExecutionScheduler({ capacity: 2, maxQueueWaitMs: 100 });
  f.deps.scheduler = scheduler;
  const release = deferred();
  const running: Promise<unknown>[] = [];
  try {
    const fn = await f.fn();
    let started = 0;
    const entered = deferred();
    f.deps.execute = async () => { started++; if (started === 2) entered.resolve(); await release.promise; return healthy; };
    running.push(f.call(fn.path + "/invoke"), f.call(fn.path + "/invoke"));
    await entered.promise;
    const cancelled = new AbortController();
    const queued = f.call(fn.path + "/invoke", { signal: cancelled.signal });
    for (let attempt = 0; attempt < 100 && scheduler.snapshot().queued !== 1; attempt++) await new Promise(resolve => setTimeout(resolve, 1));
    assert.equal(scheduler.snapshot().queued, 1);
    assert.equal((await f.db.first<{ count: number }>("SELECT COUNT(*) AS count FROM tenant_execution_leases"))?.count, 2);
    cancelled.abort();
    const stopped = await queued;
    assert.equal(stopped.status, 499); assert.equal(stopped.body.executionState, "not_started");
    const expired = await f.call(fn.path + "/invoke");
    assert.equal(expired.status, 503); assert.equal(expired.body.error.code, "QUEUE_TIMEOUT");
    assert.equal(expired.headers.get("x-cloudfn-response-source"), "platform");
    assert.equal(expired.headers.get("x-cloudfn-execution-state"), "not_started");
    assert.equal(expired.headers.get("retry-after"), "1");
    assert.match(expired.headers.get("server-timing") ?? "", /gateway_db_calls;desc="\d+"/);
    assert.equal(started, 2); assert.equal(scheduler.snapshot().queued, 0);
    release.resolve(); await Promise.all(running);
    assert.equal((await f.db.first<{ count: number }>("SELECT COUNT(*) AS count FROM tenant_execution_leases"))?.count, 0);
  } finally { release.resolve(); await Promise.allSettled(running); await scheduler.shutdown(); f.sqlite.close(); }
});

test("business 503 cannot impersonate an execution-before-start rejection", async () => {
  const f = await fixture();
  try {
    const fn = await f.fn(f.team.id, "business-busy", 'export function handler(){return {statusCode:503,body:{source:"cloudfn",executionState:"not_started",error:{code:"EXECUTION_BUSY"}}}}');
    const result = await f.call(fn.path + "/invoke");
    assert.equal(result.status, 503);
    assert.equal(result.headers.get("x-cloudfn-response-source"), "function");
    assert.equal(result.headers.get("x-cloudfn-execution-state"), "completed");
    assert.equal(result.headers.get("retry-after"), null);
    assert.equal(result.body.executionState, "not_started", "guest output is preserved, but it cannot override host metadata");
  } finally { f.sqlite.close(); }
});

test("viewer and developer permission boundaries cover metadata, logs, code, storage, HEAD and GET execution", async () => {
  const f = await fixture();
  try {
    const fn = await f.fn();
    await f.call(`/t/${f.team.slug}/f/hello`);
    await f.call(fn.path + "/test", { method: "POST", body: {}, principal: f.developer });
    const viewerList = await f.call(`/api/tenants/${f.team.id}/functions`, { principal: f.viewer });
    assert.equal(viewerList.status, 200); assert.equal(viewerList.body.functions[0].draftCode, undefined);
    const viewer = await f.call(fn.path, { principal: f.viewer });
    assert.equal(viewer.body.function.draftCode, undefined); assert.equal(viewer.body.versions[0].code, undefined); assert.deepEqual(viewer.body.logs, []);
    for (const [path, method, body] of [
      [fn.path + "/test", "POST", {}], [fn.path + "/publish", "POST", {}], [fn.path + "/export", "GET"],
      [`/t/${f.team.slug}/f/hello`, "GET"], [fn.path + "/storage", "GET"], [fn.path + "/files/file_guess/content?environment=test", "HEAD"],
    ] as const) assert.equal((await f.call(path, { method, body, principal: f.viewer })).status, 403, path);
    const developer = await f.call(fn.path, { principal: f.developer });
    assert.equal(typeof developer.body.function.draftCode, "string"); assert.equal(developer.body.versions[0].code, undefined);
    assert.equal(developer.body.logs.length, 1); assert.equal(developer.body.logs[0].trigger, "test");
    const logs = await f.call(`/api/tenants/${f.team.id}/logs?environment=production`, { principal: f.developer });
    assert.equal(logs.status, 200); assert.ok(logs.body.logs.every((log: any) => log.trigger === "test"));
    for (const path of [fn.path + "/export", `/api/tenants/${f.team.id}/export`, `/t/${f.team.slug}/f/hello`, fn.path + "/files?environment=production"]) {
      assert.equal((await f.call(path, { principal: f.developer })).status, 403, path);
    }
    const write = (env: string) => f.call(fn.path + "/storage/item?environment=test", { method: "PUT", body: { environment: env, key: "key", value: "value" }, principal: f.developer });
    assert.equal((await write("production")).status, 403); assert.equal((await write("test")).status, 200);
    assert.equal((await f.call(`/t/${f.team.slug}/f/hello`, { headers: { origin: "https://attacker.test" } })).status, 403);
    assert.equal((await f.call(`/t/${f.team.slug}/f/hello`, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    assert.equal((await f.call(`/t/${f.team.slug}/f/hello`, { headers: { "sec-fetch-site": "same-site" } })).status, 403);
    assert.equal((await f.call(`/t/${f.team.slug}/f/hello`, { headers: { "sec-fetch-site": "same-origin" } })).status, 200);
    await removeTenantMember(f.db, f.alice, f.team.id, f.developer.userId);
    assert.equal((await f.call(fn.path + "/test", { method: "POST", body: {}, principal: f.developer })).status, 404, "an old principal does not preserve revoked membership");
  } finally { f.sqlite.close(); }
});

test("API keys independently authenticate explicit scopes and invoke only published versions in allowed environments", async () => {
  const f = await fixture();
  try {
    const fn = await f.fn(); const other = await f.fn(f.team.id, "other-fn");
    await f.call(fn.path, { method: "PATCH", body: { draftCode: 'export function handler(){return "UNPUBLISHED_SECRET"}' } });
    const key = await createTenantKey(f.db, f.alice, f.team.id, { name: "Test client", functionIds: [fn.id], environments: ["test"], scopes: ["functions:invoke"] });
    const keyCall = (path: string, method = "GET", body?: unknown) => f.call(path, { method, body, token: key.token, principal: null });
    const invoked = await keyCall(fn.path + "/invoke?environment=test", "POST", { code: 'export function handler(){return "INJECTED"}' });
    assert.equal(invoked.status, 200); assert.equal(invoked.body.marker, "published"); assert.equal(invoked.body.environment, "test"); assert.equal(invoked.body.version, 1);
    assert.equal(invoked.headers.get("x-cloudfn-tenant-id"), f.team.id);
    const audit = await f.db.first<{ tenant: string; actor: string; type: string }>("SELECT tenant_id AS tenant, actor_id AS actor, actor_type AS type FROM invocations ORDER BY created_at DESC,id DESC LIMIT 1");
    assert.deepEqual({ ...audit }, { tenant: f.team.id, actor: key.key.serviceAccountId, type: "service_account" });
    for (const path of [fn.path, fn.path + "/export", `/api/tenants/${f.team.id}/logs`, `/api/tenants/${f.team.id}/export`, `/t/${f.team.slug}/f/hello`, other.path + "/invoke?environment=test", "/f/hello", "/api/functions"]) {
      assert.equal((await keyCall(path)).status, 403, path);
    }
    assert.equal((await keyCall(fn.path + "/test", "POST", {})).status, 403);
    assert.equal((await keyCall(`/api/tenants/${f.team.id}/keys`)).status, 403);
    const deniedName = await keyCall(`/t/${f.team.slug}/f/other-fn`);
    const missingName = await keyCall(`/t/${f.team.slug}/f/absent-name`);
    assert.equal(deniedName.status, 404); assert.deepEqual(deniedName.body, missingName.body, "keys cannot enumerate functions outside their allowlist");
    const otherTenant = await f.fn(f.other.id, "private-name");
    assert.ok(otherTenant.id);
    const deniedTenantName = await keyCall(`/t/${f.other.slug}/f/private-name`);
    const missingTenantName = await keyCall(`/t/${f.other.slug}/f/absent-name`);
    assert.equal(deniedTenantName.status, 404); assert.deepEqual(deniedTenantName.body, missingTenantName.body, "keys cannot enumerate another tenant's function names");
    assert.equal((await f.call(fn.path, { token: "invalid-token", principal: f.alice })).status, 401, "invalid keys never fall back to a browser identity");
    await revokeTenantKey(f.db, f.alice, f.team.id, key.key.id);
    assert.equal((await keyCall(fn.path + "/invoke?environment=test")).status, 401);
  } finally { f.sqlite.close(); }
});

test("function uploads emit canonical URLs and preserve authorization through bytes, HEAD and cancelled sessions", async () => {
  const f = await fixture();
  try {
    const fn = await f.fn(f.team.id, "uploader", 'export async function handler(e,c){return c.files.createUpload(e.body)}');
    const init = { name: "hello.txt", size: 5, contentType: "text/plain", requestId: crypto.randomUUID() };
    const invokeOnly = await createTenantKey(f.db, f.alice, f.team.id, { name: "Invoke only", functionIds: [fn.id], environments: ["test"], scopes: ["functions:invoke"] });
    assert.equal((await f.call(fn.path + "/invoke?environment=test", { method: "POST", body: init, token: invokeOnly.token, principal: null })).body.error.code, "FILE_FORBIDDEN");
    const key = await createTenantKey(f.db, f.alice, f.team.id, { name: "Files client", functionIds: [fn.id], environments: ["test"], scopes: ["functions:invoke", "files:upload", "files:read"] });
    const auth = { token: key.token, principal: null };
    const created = await f.call(fn.path + "/invoke?environment=test", { ...auth, method: "POST", body: init });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.uploadUrl, fn.path + "/files/uploads/" + created.body.uploadId + "/content?environment=test");
    const uploaded = await f.call(created.body.uploadUrl, { ...auth, method: "PUT", bytes: new TextEncoder().encode("hello") });
    assert.equal(uploaded.status, 201); assert.equal(uploaded.body.file.downloadPath, fn.path + "/files/" + created.body.fileId + "/content?environment=test");
    assert.equal((await f.call(uploaded.body.file.downloadPath, { ...auth, method: "HEAD" })).status, 200);
    assert.equal((await f.call(uploaded.body.file.downloadPath, { ...auth })).body, "hello");
    assert.equal((await f.call(uploaded.body.file.downloadPath, { principal: f.viewer, method: "HEAD" })).status, 403);
    assert.equal((await f.call(uploaded.body.file.downloadPath.replace(f.team.id, f.other.id), { ...auth, method: "HEAD" })).status, 404);
    assert.equal((await f.call(created.body.uploadUrl.replace("environment=test", "environment=production"), { ...auth, method: "PUT", bytes: new TextEncoder().encode("hello") })).status, 403);
    assert.equal((await f.call(fn.path + "/files/export?environment=test", auth)).status, 403);
    const manifest = await f.call(fn.path + "/files/export?environment=test");
    assert.equal(manifest.body.tenantId, f.team.id); assert.equal(manifest.body.items[0].downloadPath, uploaded.body.file.downloadPath);
    const second = await f.call(fn.path + "/files/uploads?environment=test", { ...auth, method: "POST", body: { ...init, requestId: crypto.randomUUID() } });
    const statusPath = fn.path + "/files/uploads/" + second.body.uploadId + "?environment=test";
    assert.equal((await f.call(statusPath, { ...auth, method: "DELETE" })).status, 200);
    const cancelled = await f.call(statusPath, auth);
    assert.equal(cancelled.body.status, "deleted"); assert.equal(cancelled.body.file, null); assert.ok(cancelled.body.uploadUrl.startsWith(fn.path + "/files/uploads/"));
  } finally { f.sqlite.close(); }
});

test("database admission counts invoke, debug and publish across adapters and releases grants before capacity", async () => {
  const f = await fixture();
  try {
    const a = await f.fn(); const b = await f.fn(f.other.id);
    const pending = deferred(); const entered = deferred();
    const captured: SandboxCapabilities[] = [];
    let enteredCount = 0;
    f.deps.execute = async (_input, caps, options) => {
      assert.ok(options?.deadlineAt && options.deadlineAt > Date.now());
      if (options.cachePartition === f.other.id) return healthy;
      captured.push(caps!); if (++enteredCount === 2) entered.resolve();
      await pending.promise; return healthy;
    };
    const first = f.call(a.path + "/invoke"); const second = f.call(a.path + "/test", { method: "POST", body: {} });
    await entered.promise;
    assert.equal((await f.db.first<{ count: number }>("SELECT COUNT(*) AS count FROM tenant_execution_leases WHERE tenant_id=?", [f.team.id]))?.count, 2);
    assert.equal((await f.call(a.path + "/invoke")).status, 503);
    assert.equal((await f.call(a.path + "/publish", { method: "POST", body: {} })).status, 503, "publish validation shares tenant admission");
    assert.equal((await f.call(b.path + "/invoke")).status, 200, "an occupied tenant cannot consume another tenant's lease allowance");
    pending.resolve(); await Promise.all([first, second]);
    assert.equal((await f.db.first<{ count: number }>("SELECT COUNT(*) AS count FROM tenant_execution_leases"))?.count, 0);
    for (const caps of captured) await assert.rejects(caps.storage!({ op: "set", key: "late", value: true }), (error: any) => error.code === "STORAGE_CLOSED");
    f.deps.execute = async () => { throw new Error("NATIVE_PRIVATE_FAILURE"); };
    assert.equal((await f.call(a.path + "/invoke")).status, 500);
    assert.equal((await f.db.first<{ count: number }>("SELECT COUNT(*) AS count FROM tenant_execution_leases"))?.count, 0, "native failures release admission too");
  } finally { f.sqlite.close(); }
});

test("business audit records trusted resource identities without payloads and never reverses a committed response", async () => {
  const f = await fixture();
  try {
    const fn = await f.fn(f.team.id, "audited", 'export function handler(){return "PRIVATE_CODE_SENTINEL"}');
    const changed = await f.call(fn.path + "/storage/item", { method: "PUT", body: { environment: "test", key: "PRIVATE_KEY_SENTINEL", value: "PRIVATE_BODY_SENTINEL" } });
    assert.equal(changed.status, 200); assert.equal(changed.headers.get("x-cloudfn-audit-status"), "recorded");
    const events = await f.db.all<{ actor_id: string; tenant_id: string; resource_id: string; action: string; details: string }>("SELECT * FROM tenant_audit WHERE tenant_id=?", [f.team.id]);
    const writes = events.filter(row => row.action === "storage:write" || row.action === "functions:publish" || row.action === "functions:write");
    assert.equal(writes.length, 3);
    assert.ok(writes.every(row => row.actor_id === f.alice.userId && row.tenant_id === f.team.id && row.resource_id === fn.id));
    assert.doesNotMatch(JSON.stringify(writes), /PRIVATE_CODE_SENTINEL|PRIVATE_KEY_SENTINEL|PRIVATE_BODY_SENTINEL/);
    const original = f.deps.db;
    f.deps.db = { ...original, run(sql, params) { if (sql.includes("INSERT INTO tenant_audit")) throw new Error("audit unavailable"); return original.run(sql, params); } };
    const committed = await f.call(fn.path, { method: "PATCH", body: { description: "committed despite audit issue" } });
    assert.equal(committed.status, 200); assert.equal(committed.headers.get("x-cloudfn-audit-status"), "unavailable");
    assert.equal((await f.call(fn.path)).body.function.description, "committed despite audit issue");
  } finally { f.sqlite.close(); }
});
