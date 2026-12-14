import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import assert from "node:assert/strict";

// This smoke test starts a short-lived loopback HTTP server with an isolated DB.
const probe = createServer();
await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const directory = await mkdtemp(join(tmpdir(), "cloudfn-smoke-"));
const token = randomBytes(32).toString("hex");
const origin = `http://127.0.0.1:${port}`;
let child;
async function start() {
  child = spawn(process.execPath, ["--import", "tsx", "deploy/server.ts"], {
    cwd: process.cwd(), env: { ...process.env, NODE_ENV: "production", ADMIN_TOKEN: token, PORT: String(port), HOST: "127.0.0.1", PUBLIC_ORIGIN: origin, DB_PATH: join(directory, "db.sqlite"), FILES_DIR: join(directory, "files") }, stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Server readiness timeout")), 15_000);
    child.stdout.on("data", value => { if (String(value).includes("is listening")) { clearTimeout(timeout); resolve(); } });
    child.once("exit", code => { clearTimeout(timeout); reject(new Error(`Server exited before ready (${code})`)); });
    child.once("error", reject);
  });
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGTERM");
  const forced = setTimeout(() => child.kill("SIGKILL"), 5000);
  await exited;
  clearTimeout(forced);
}
async function api(path, { method = "GET", body, auth = true, headers = {} } = {}) {
  return fetch(origin + path, { method, redirect: "manual", headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
try {
  await start();
  const health = await api("/api/health", { auth: false });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).version, "0.7.0");
  assert.equal((await api("/api/functions", { auth: false })).status, 401);
  assert.equal((await api("/api/functions", { auth: false, headers: { "oai-authenticated-user-id": "spoofed" } })).status, 401);
  assert.equal((await api("/", { auth: false })).status, 303);
  const login = await fetch(origin + "/auth/login", { method: "POST", redirect: "manual", headers: { origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }) });
  assert.equal(login.status, 303);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  assert.equal((await api("/api/functions", { auth: false, headers: { cookie } })).status, 200);
  assert.equal((await api("/api/functions", { auth: false, method: "POST", body: { name: "csrf-check" }, headers: { cookie } })).status, 403);
  const created = await api("/api/functions", { method: "POST", body: { name: "smoke-check", template: "hello" } });
  assert.equal(created.status, 201);
  const fn = (await created.json()).function;
  const published = await api(`/api/functions/${fn.id}/publish`, { method: "POST", body: { expectedRevision: fn.revision } });
  assert.equal(published.status, 201);
  const result = await api("/f/smoke-check?name=Smoke");
  assert.equal(result.status, 200);
  assert.equal((await result.json()).message, "Hello, Smoke!");
  assert.ok(result.headers.get("x-cloudfn-invocation-id"));
  assert.match(result.headers.get("server-timing") ?? "", /response_ready;dur=[\d.]+/);
  // These counters cover the business service; tenant authorization/admission
  // is outside this historical v0.5 metric scope.
  assert.match(result.headers.get("server-timing") ?? "", /db_calls;desc="?3"?/);
  assert.match(result.headers.get("server-timing") ?? "", /db_statements;desc="?5"?/);
  const storedCreate = await api("/api/functions", { method: "POST", body: { name: "storage-check", template: "storage" } });
  assert.equal(storedCreate.status, 201);
  const storedFn = (await storedCreate.json()).function;
  const storageBase = `/api/functions/${storedFn.id}`;
  const testWrite = await api(`${storageBase}/test`, { method: "POST", body: { event: { method: "POST", body: { title: "debug-value" } } } });
  const testWriteBody = await testWrite.json();
  assert.equal(testWriteBody.invocation.status, "success", JSON.stringify(testWriteBody));
  assert.equal(testWriteBody.invocation.output.body.environment, "test");
  assert.equal(testWriteBody.invocation.performance.clock, "monotonic");
  assert.equal(testWriteBody.invocation.performance.capturedAt, "before-log");
  assert.equal(typeof testWriteBody.invocation.performance.execution.workerReused, "boolean");
  assert.ok(testWriteBody.invocation.performance.completion.responseReadyMs >= testWriteBody.invocation.performance.timings.beforeLogMs);
  assert.equal((await api(`${storageBase}/publish`, { method: "POST", body: {} })).status, 201);
  const liveWrite = await api("/f/storage-check", { method: "POST", body: { title: "production-value", ifRevision: null } });
  const liveWriteBody = await liveWrite.json();
  assert.equal(liveWrite.status, 200, JSON.stringify(liveWriteBody));
  assert.equal(liveWriteBody.environment, "production");
  assert.equal((await api("/f/storage-check", { method: "POST", body: { title: "duplicate", ifRevision: null } })).status, 409);
  const storedTest = await (await api(`${storageBase}/storage/item?environment=test&key=site-settings`)).json();
  assert.equal(storedTest.item.value.title, "debug-value");
  assert.equal((await api(`${storageBase}/storage/item`, { method: "PUT", auth: false, headers: { cookie }, body: { environment: "production", key: "forbidden", value: true } })).status, 403);
  const protectedDelete = await api(storageBase, { method: "DELETE" });
  assert.equal(protectedDelete.status, 409);
  assert.equal((await protectedDelete.json()).error.code, "STORAGE_NOT_EMPTY");
  const storageExport = await api(`${storageBase}/storage/export?environment=production`);
  assert.equal(storageExport.status, 200);
  assert.equal((await storageExport.json()).format, "cloudfn-data-v1");
  const page = await api("/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /CloudFn/);
  await stop();
  await start();
  const afterRestart = await api(`/api/functions/${fn.id}`);
  assert.equal(afterRestart.status, 200);
  const persisted = await afterRestart.json();
  assert.equal(persisted.function.activeVersion, 1);
  assert.equal(persisted.versions.length, 1);
  assert.equal(persisted.logs.length, 1);
  assert.equal(persisted.logs[0].performance.capturedAt, "before-log");
  assert.equal(persisted.logs[0].performance.database.calls, 2);
  assert.equal(persisted.logs[0].performance.completion, undefined);
  assert.equal((await api("/f/smoke-check?name=Restart")).status, 200);
  const liveRead = await api("/f/storage-check");
  assert.equal(liveRead.status, 200);
  const liveReadBody = await liveRead.json();
  assert.equal(liveReadBody.item.value.title, "production-value");
  assert.equal(liveReadBody.item.revision, liveWriteBody.revision);
  const testRead = await (await api(`${storageBase}/storage/item?environment=test&key=site-settings`)).json();
  assert.equal(testRead.item.value.title, "debug-value");
  const listing = await (await api(`${storageBase}/storage?environment=production`)).json();
  assert.equal(listing.stats.count, 1);
  assert.equal(listing.items[0].key, "site-settings");
  const latest = await (await api(`${storageBase}/storage/item?environment=production&key=site-settings`)).json();
  const edited = await api(`${storageBase}/storage/item`, { method: "PUT", body: { environment: "production", key: "site-settings", value: { title: "after-restart" }, ifRevision: latest.item.revision } });
  assert.equal(edited.status, 200);
  const stale = await api(`${storageBase}/storage/item`, { method: "PUT", body: { environment: "production", key: "site-settings", value: { title: "stale" }, ifRevision: latest.item.revision } });
  assert.equal(stale.status, 409);
  console.log("HTTP smoke passed: authentication, CSRF, static console, publish/invoke, storage worker RPC, debug/production isolation, CAS, data export/deletion guard, and restart persistence.");
} finally {
  await stop();
  await rm(directory, { recursive: true, force: true });
}
