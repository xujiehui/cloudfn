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
  const deps: ServiceDependencies = { db: sqliteAdapter(sqlite), ownerId: "alice", execute: (input, capabilities) => executeSandbox(quickjs, input, capabilities), validate: code => validateSandboxCode(quickjs, code), deploymentMode: "selfhost" };
  const call = async (path: string, method = "GET", body?: unknown, owner = "alice", headers: Record<string, string> = {}) => {
    const response = await handleService(new Request(`https://cloudfn.test${path}`, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { ...deps, ownerId: owner });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  };
  return { sqlite, deps, call };
}

test("create, test, publish, invoke, save draft, publish v2, rollback and persistence form a real workflow", async () => {
  const { sqlite, call } = fixture();
  try {
    const empty = await call("/api/functions");
    assert.equal(empty.body.functions.length, 0);
    const created = await call("/api/functions", "POST", { name: "hello", template: "hello" });
    assert.equal(created.status, 201);
    const id = created.body.function.id;
    assert.equal((await call("/f/hello")).status, 409);
    const testRun = await call(`/api/functions/${id}/test`, "POST", { event: { query: { name: "Alice" } } });
    assert.equal(testRun.body.invocation.status, "success");
    assert.equal(testRun.body.invocation.version, null);
    assert.equal(testRun.body.invocation.output.body.message, "Hello, Alice!");
    assert.equal(testRun.body.invocation.logs.length, 1);
    const v1 = await call(`/api/functions/${id}/publish`, "POST", {});
    assert.equal(v1.status, 201);
    assert.equal(v1.body.version.version, 1);
    const first = await call("/f/hello?name=Bob");
    assert.equal(first.body.message, "Hello, Bob!");
    assert.equal(first.headers.get("x-cloudfn-version"), "1");
    const code = 'export function handler(event) { return {statusCode: 201, body: {release: "two", value: event.body}}; }';
    assert.equal((await call(`/api/functions/${id}`, "PATCH", { draftCode: code })).status, 200);
    assert.equal((await call("/f/hello?name=Draft")).body.message, "Hello, Draft!");
    const v2 = await call(`/api/functions/${id}/publish`, "POST", { code });
    assert.equal(v2.body.version.version, 2);
    const second = await call("/f/hello", "POST", { value: 5 });
    assert.equal(second.status, 201);
    assert.deepEqual(second.body, { release: "two", value: { value: 5 } });
    await call(`/api/functions/${id}/rollback`, "POST", { version: 1 });
    assert.equal((await call("/f/hello")).body.message, "Hello, World!");
    const detail = await call(`/api/functions/${id}`);
    assert.equal(detail.body.function.draftCode, code);
    assert.equal(detail.body.function.activeVersion, 1);
    assert.equal(detail.body.versions.length, 2);
    assert.equal(detail.body.logs.length, 5);
    const exported = await call("/api/export");
    assert.equal(exported.body.versions.length, 2);
    assert.equal(exported.body.functions[0].invocationCount, 5);
    assert.match(exported.headers.get("content-disposition")!, /attachment/);
  } finally { sqlite.close(); }
});

test("owner boundaries protect code, publish, logs and invocation", async () => {
  const { sqlite, call } = fixture();
  try {
    const created = await call("/api/functions", "POST", { name: "private-fn" });
    const id = created.body.function.id;
    for (const [path, method, body] of [[`/api/functions/${id}`, "GET", undefined], [`/api/functions/${id}/publish`, "POST", {}], [`/api/functions/${id}`, "DELETE", undefined]] as const) {
      assert.equal((await call(path, method, body, "bob")).status, 404);
    }
    assert.equal((await call("/api/functions", "GET", undefined, "bob")).body.functions.length, 0);
    assert.equal((await call("/api/logs", "GET", undefined, "bob")).body.logs.length, 0);
    assert.equal((await call("/f/private-fn", "GET", undefined, "bob")).status, 404);
    assert.equal((await call("/api/functions", "GET", undefined, "")).status, 401);
    assert.equal((await call("/api/health", "GET", undefined, "")).status, 200);
    assert.equal((await call("/api/functions", "POST", { name: "csrf-fn" }, "alice", { origin: "https://other.test" })).status, 403);
  } finally { sqlite.close(); }
});

test("failed publish leaves the active version unchanged; concurrent stale publishes cannot overwrite", async () => {
  const { sqlite, call } = fixture();
  try {
    const { body } = await call("/api/functions", "POST", { name: "versioned" });
    const id = body.function.id;
    await call(`/api/functions/${id}/publish`, "POST", {});
    for (const code of ["export function handler( {", "export const nope = 1", 'import fs from "node:fs"; export function handler(){return 1}']) {
      assert.equal((await call(`/api/functions/${id}/publish`, "POST", { code })).status, 422);
    }
    const results = await Promise.all([2, 3].map(n => call(`/api/functions/${id}/publish`, "POST", { code: `export function handler(){return ${n}}` })));
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    assert.equal((await call(`/api/functions/${id}/publish`, "POST", { code: "export function handler(){return 4}" })).body.version.version, 3);
    const detail = await call(`/api/functions/${id}`);
    assert.equal(detail.body.versions.length, 3);
    assert.equal((await call(`/api/functions/${id}/rollback`, "POST", { version: 99 })).status, 404);
  } finally { sqlite.close(); }
});

test("revision checks reject stale saves and publishes without losing a newer draft", async () => {
  const { sqlite, call } = fixture();
  try {
    const created = await call("/api/functions", "POST", { name: "revisioned" });
    const id = created.body.function.id;
    assert.equal(created.body.function.revision, 0);
    const code = "export function handler(){return 2}";
    const saved = await call(`/api/functions/${id}`, "PATCH", { draftCode: code, expectedRevision: 0 });
    assert.equal(saved.body.function.revision, 1);
    assert.equal((await call(`/api/functions/${id}`, "PATCH", { draftCode: "old", expectedRevision: 0 })).status, 409);
    assert.equal((await call(`/api/functions/${id}/publish`, "POST", { code: created.body.function.draftCode, expectedRevision: 0 })).status, 409);
    assert.equal((await call(`/api/functions/${id}`)).body.function.draftCode, code);
    assert.equal((await call(`/api/functions/${id}/publish`, "POST", { code, expectedRevision: 1 })).status, 201);
  } finally { sqlite.close(); }
});

test("errors are recorded and later calls remain usable; credentials are not passed to functions", async () => {
  const { sqlite, call } = fixture();
  try {
    const { body } = await call("/api/functions", "POST", { name: "error-case" });
    const id = body.function.id;
    const bad = await call(`/api/functions/${id}/test`, "POST", { code: 'export function handler(){throw new Error("custom failure")}', event: {} });
    assert.equal(bad.body.invocation.status, "error");
    assert.match(bad.body.invocation.error, /custom failure/);
    const loop = await call(`/api/functions/${id}/test`, "POST", { code: "export function handler(){while(true){}}", event: {} });
    assert.equal(loop.body.invocation.status, "error");
    assert.equal(loop.body.invocation.errorCode, "EXECUTION_LIMIT");
    await call(`/api/functions/${id}/publish`, "POST", { code: "export function handler(event){return event.headers}" });
    const response = await call("/f/error-case", "GET", undefined, "alice", { authorization: "Bearer should-not-leak", cookie: "secret=session", "oai-authenticated-user-id": "private" });
    assert.equal(response.body.authorization, undefined);
    assert.equal(response.body.cookie, undefined);
    const list = await call("/api/functions");
    assert.equal(list.body.stats.invocationCount, 3);
    assert.equal(list.body.stats.successRate, 33.3);
  } finally { sqlite.close(); }
});

test("input limits, duplicates, bad JSON and rate limits return explicit errors", async () => {
  const { sqlite, deps, call } = fixture();
  try {
    const created = await call("/api/functions", "POST", { name: "bounded" });
    const id = created.body.function.id;
    assert.equal((await call("/api/functions", "POST", { name: "bounded" })).status, 409);
    assert.equal((await call("/api/functions", "POST", { name: "../bad" })).status, 400);
    assert.equal((await call(`/api/functions/${id}`, "PATCH", { draftCode: "x".repeat(65_537) })).status, 400);
    assert.equal((await call(`/api/functions/${id}/test`, "POST", { event: { text: "x".repeat(65_536) } })).status, 413);
    const invalid = await handleService(new Request("https://cloudfn.test/api/functions", { method: "POST", body: "{broken" }), deps);
    assert.equal(invalid.status, 400);
    sqlite.prepare("INSERT INTO rate_limits (key, bucket, hits) VALUES (?, ?, ?)").run("alice:invoke", Math.floor(Date.now() / 60_000), 60);
    const limited = await call(`/api/functions/${id}/test`, "POST", { event: {} });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
  } finally { sqlite.close(); }
});

test("deleting a function deletes only its related versions and execution records", async () => {
  const { sqlite, call } = fixture();
  try {
    const created = await call("/api/functions", "POST", { name: "deletable" });
    const id = created.body.function.id;
    await call(`/api/functions/${id}/publish`, "POST", {});
    await call("/f/deletable");
    await call("/api/functions", "POST", { name: "keep-this" });
    assert.equal((await call(`/api/functions/${id}`, "DELETE")).status, 200);
    assert.equal((await call("/api/functions")).body.functions.length, 1);
    assert.equal((await call("/api/logs")).body.logs.length, 0);
    assert.equal((await call(`/api/functions/${id}`)).status, 404);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM function_versions").get()?.n, 0);
  } finally { sqlite.close(); }
});

test("invalid HTTP envelopes count as errors, and log truncation survives a reload", async () => {
  const { sqlite, call } = fixture();
  try {
    const created = await call("/api/functions", "POST", { name: "envelope" });
    const id = created.body.function.id;
    await call(`/api/functions/${id}/publish`, "POST", { code: "export function handler(){return {statusCode:999,body:{}}}" });
    assert.equal((await call("/f/envelope")).status, 502);
    let detail = await call(`/api/functions/${id}`);
    assert.equal(detail.body.logs[0].status, "error");
    assert.equal(detail.body.logs[0].errorCode, "INVALID_HTTP_STATUS");
    const run = await call(`/api/functions/${id}/test`, "POST", { code: 'export function handler(){for(let i=0;i<150;i++)console.log("entry",i);return true}', event: {} });
    assert.equal(run.body.invocation.logsTruncated, true);
    detail = await call(`/api/functions/${id}`);
    assert.equal(detail.body.logs.find((log: {id: string}) => log.id === run.body.invocation.id).logsTruncated, true);
    assert.equal((await call("/api/functions")).body.stats.successRate, 50);
  } finally { sqlite.close(); }
});
