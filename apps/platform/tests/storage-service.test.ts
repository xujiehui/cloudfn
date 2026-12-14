import { test, before } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { executeSandbox, validateSandboxCode } from "../lib/sandbox-core";
import { handleService, type ServiceDependencies } from "../lib/service";
import { openDatabase, migrate, sqliteAdapter } from "../deploy/sqlite";

let quickjs: QuickJSWASMModule;
before(async () => { quickjs = await newQuickJSWASMModuleFromVariant(variant); });
function fixture() {
  const sqlite = openDatabase(":memory:");
  migrate(sqlite, resolve("drizzle"));
  const deps: ServiceDependencies = {
    db: sqliteAdapter(sqlite), ownerId: "alice", deploymentMode: "selfhost",
    execute: (input, capabilities) => executeSandbox(quickjs, input, capabilities),
    validate: code => validateSandboxCode(quickjs, code),
  };
  const call = async (path: string, method = "GET", body?: unknown, ownerId = "alice") => {
    const result = await handleService(new Request(`https://cloudfn.test${path}`, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    }), { ...deps, ownerId });
    const content = await result.text();
    return { status: result.status, body: content ? JSON.parse(content) : null, headers: result.headers };
  };
  const create = async (name: string, owner = "alice") => {
    const result = await call("/api/functions", "POST", { name, template: "storage" }, owner);
    assert.equal(result.status, 201);
    return result.body.function;
  };
  return { sqlite, call, create };
}

test("real sandbox storage persists and debug/HTTP environments remain isolated across releases", async () => {
  const { sqlite, call, create } = fixture();
  try {
    const fn = await create("stored-settings");
    const base = `/api/functions/${fn.id}`;
    const testRun = await call(`${base}/test`, "POST", { event: { method: "POST", body: { title: "test-only" }, environment: "production", ownerId: "bob" } });
    assert.equal(testRun.body.invocation.status, "success", JSON.stringify(testRun.body));
    assert.equal(testRun.body.invocation.output.body.environment, "test");
    assert.equal((await call(`${base}/storage/item?environment=test&key=site-settings`)).body.item.value.title, "test-only");
    assert.equal((await call(`${base}/storage/item?environment=production&key=site-settings`)).body.item, null);
    assert.equal((await call(`${base}/publish`, "POST", {})).status, 201);
    const posted = await call("/f/stored-settings", "POST", { title: "live-data" });
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    assert.equal(posted.body.environment, "production");
    const before = (await call("/f/stored-settings")).body.item;
    assert.equal(before.value.title, "live-data");
    await call(`${base}/publish`, "POST", { code: "export async function handler(e,c){return {statusCode:200,body:await c.storage.get('site-settings')}}" });
    assert.equal((await call("/f/stored-settings")).body.revision, before.revision);
    await call(`${base}/rollback`, "POST", { version: 1 });
    assert.equal((await call("/f/stored-settings")).body.item.revision, before.revision);
    assert.equal((await call(`${base}/storage/item?environment=test&key=site-settings`)).body.item.value.title, "test-only");
  } finally { sqlite.close(); }
});

test("storage management protects owner/function/environment and rejects stale writes", async () => {
  const { sqlite, call, create } = fixture();
  try {
    const a = await create("function-alpha");
    const b = await create("function-beta");
    const base = `/api/functions/${a.id}/storage`;
    const first = await call(`${base}/item`, "PUT", { environment: "test", key: "settings", value: { title: "first" }, ifRevision: null });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const revision = first.body.item.revision;
    assert.equal(typeof revision, "string");
    for (const route of [base, `${base}/item?key=settings`, `${base}/export`]) {
      assert.equal((await call(route, "GET", undefined, "bob")).status, 404);
    }
    assert.equal((await call(`${base}/item`, "PUT", { environment: "test", key: "settings", value: 1 }, "bob")).status, 404);
    assert.equal((await call(`/api/functions/${b.id}/storage/item?environment=test&key=settings`)).body.item, null);
    assert.equal((await call(`${base}/item?environment=production&key=settings`)).body.item, null);
    const updates = await Promise.all(["left", "right"].map(title => call(`${base}/item`, "PUT", { environment: "test", key: "settings", value: { title }, ifRevision: revision })));
    assert.deepEqual(updates.map(x => x.status).sort(), [200, 409]);
    const staleDelete = await call(`${base}/item`, "DELETE", { environment: "test", key: "settings", ifRevision: revision });
    assert.equal(staleDelete.status, 409);
    assert.equal(staleDelete.body.error.code, "STORAGE_CONFLICT");
    const page = await call(`${base}?environment=test`);
    assert.equal(page.body.items.length, 1);
    assert.equal(page.body.stats.count, 1);
    assert.ok(page.body.stats.totalBytes > 0);
    assert.equal(page.body.environment, "test");
    assert.equal(page.body.limits.valueBytes, 32768);
  } finally { sqlite.close(); }
});

test("business data prevents function deletion until both environments are explicitly emptied", async () => {
  const { sqlite, call, create } = fixture();
  try {
    const fn = await create("retained-data");
    const base = `/api/functions/${fn.id}`;
    for (const environment of ["test", "production"]) await call(`${base}/storage/item`, "PUT", { environment, key: "record", value: { environment } });
    const blocked = await call(base, "DELETE");
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "STORAGE_NOT_EMPTY");
    const exported = await call(`${base}/storage/export?environment=test`);
    assert.equal(exported.status, 200);
    assert.equal(exported.body.format, "cloudfn-data-v1");
    assert.equal(exported.body.environment, "test");
    assert.match(exported.headers.get("content-disposition")!, /retained-data-test-data\.json/);
    assert.equal(JSON.stringify(exported.body.data).includes('"environment":"production"'), false);
    await call(`${base}/storage/item`, "DELETE", { environment: "test", key: "record" });
    assert.equal((await call(base, "DELETE")).status, 409);
    await call(`${base}/storage/item`, "DELETE", { environment: "production", key: "record" });
    assert.equal((await call(base, "DELETE")).status, 200);
    assert.equal((await call(`${base}/storage/item`, "PUT", { environment: "test", key: "new", value: 1 })).status, 404);
  } finally { sqlite.close(); }
});

test("management requires a valid explicit mutation environment and preserves JSON null", async () => {
  const { sqlite, call, create } = fixture();
  try {
    const fn = await create("data-validation");
    const base = `/api/functions/${fn.id}/storage`;
    for (const environment of [undefined, "", "staging", { test: true }]) {
      const result = await call(`${base}/item`, "PUT", { environment, key: "null-key", value: null });
      assert.equal(result.status, 400);
    }
    assert.equal((await call(`${base}?environment=staging`)).status, 400);
    assert.equal((await call(`${base}/item`, "PUT", { environment: "test", key: "null-key", value: null, ifRevision: null })).status, 200);
    const saved = (await call(`${base}/item?environment=test&key=null-key`)).body.item;
    assert.equal(saved.value, null);
    assert.equal((await call(`${base}/item?environment=test&key=missing`)).body.item, null);
  } finally { sqlite.close(); }
});

test("committed storage remains after guest error and unhandled CAS maps to HTTP conflict", async () => {
  const { sqlite, call, create } = fixture();
  try {
    const fn = await create("write-error");
    const base = `/api/functions/${fn.id}`;
    const code = "export async function handler(e,c){await c.storage.set('saved',{ok:true});throw new Error('after commit')}";
    const failed = await call(`${base}/test`, "POST", { code, event: {} });
    assert.equal(failed.body.invocation.status, "error");
    assert.deepEqual((await call(`${base}/storage/item?environment=test&key=saved`)).body.item.value, { ok: true });
    await call(`${base}/publish`, "POST", { code: "export async function handler(e,c){return await c.storage.set('unique',1,{ifRevision:null})}" });
    assert.equal((await call("/f/write-error")).status, 200);
    const conflict = await call("/f/write-error");
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.equal(conflict.body.error.code, "STORAGE_CONFLICT");
  } finally { sqlite.close(); }
});
