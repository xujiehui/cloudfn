import assert from "node:assert/strict";
import { test } from "node:test";
import { createUploadClient, UploadClientError } from "@cloudfn/upload-client";

const endpoint = "https://cloudfn.example/f/file-upload";
const uploadPath = "/api/functions/fn_one/files/uploads/upload_one/content?environment=production";
const makeFile = () => new File([new Uint8Array(128 * 1024).fill(42)], "attachment.bin", { type: "application/octet-stream" });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const metadata = { id: "file_one", status: "ready", name: "attachment.bin", size: 128 * 1024, contentType: "application/octet-stream", revision: "rev_one" };
interface Scenario { loseInit?: boolean; losePut?: boolean; loseComplete?: boolean; statusAfterLostPut?: string; initialStatus?: string; unsafeURL?: string; malformedId?: boolean; abortPut?: boolean; uploadPath?: string; responseTenantId?: string }
function server(scenario: Scenario = {}) {
  const calls: Array<{ url: string; action: string; init: RequestInit }> = [];
  let status = scenario.initialStatus ?? "pending"; let initializations = 0; let puts = 0; let completes = 0;
  const session = () => ({ uploadId: "upload_one", fileId: scenario.malformedId ? undefined : "file_one", status, uploadUrl: scenario.unsafeURL ?? scenario.uploadPath ?? uploadPath, expiresAt: "2026-10-31T23:00:00.000Z", file: status === "ready" ? metadata : null, reused: initializations > 1 });
  const reply = (value: unknown, status = 200) => { const response = json(value, status); if (scenario.responseTenantId) response.headers.set("x-cloudfn-tenant-id", scenario.responseTenantId); return response; };
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    const body = init.method === "PUT" ? null : JSON.parse(String(init.body));
    calls.push({ url, action: body?.action ?? "PUT", init });
    assert.equal(new URL(url).origin, "https://cloudfn.example");
    if (init.method === "PUT") {
      puts++; assert.equal(url, "https://cloudfn.example" + (scenario.uploadPath ?? uploadPath));
      assert.ok(init.body instanceof File); assert.equal((await init.body.arrayBuffer()).byteLength, 128 * 1024);
      if (scenario.abortPut) {
        if (init.signal?.aborted) throw new DOMException("Stopped", "AbortError");
        return new Promise((_resolve, reject) => { init.signal?.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true }); });
      }
      status = scenario.statusAfterLostPut ?? "ready";
      if (scenario.losePut) { scenario.losePut = false; throw new TypeError("Lost PUT response"); }
      return reply({ file: metadata }, 201);
    }
    switch (body.action) {
      case "createUpload":
        initializations++;
        assert.equal(body.requestId, "attempt_one");
        if (scenario.loseInit) { scenario.loseInit = false; throw new TypeError("Lost initialization response"); }
        return reply(session(), initializations === 1 ? 201 : 200);
      case "getUpload": return reply(session());
      case "cancelUpload": status = "deleted"; return reply({ deleted: true, pending: false });
      case "completeUpload": {
        completes++;
        if (scenario.loseComplete) { scenario.loseComplete = false; throw new TypeError("Lost completion response"); }
        return reply({ file: metadata, record: { key: "file:file_one", value: { kind: "cloudfn-file-reference-v1", fileId: "file_one" }, revision: "record_rev" }, reused: completes > 1 });
      }
      default: throw new Error("Unexpected action");
    }
  };
  return { fetcher, calls, counts: () => ({ initializations, puts, completes }) };
}

test("upload SDK sends raw bytes larger than JSON budget and confirms the business reference", async () => {
  const fixture = server(); const stages: string[] = []; const sessions: string[] = [];
  const client = createUploadClient({ endpoint, fetch: fixture.fetcher, headers: { authorization: "Bearer test-only" } });
  const result = await client.uploadFile(makeFile(), { requestId: "attempt_one", onStage: (stage) => stages.push(stage), onSession: (value) => sessions.push(value.status) });
  assert.equal(result.file.id, "file_one"); assert.equal(result.record.value.fileId, "file_one");
  assert.deepEqual(stages, ["creating", "uploading", "completing", "ready"]); assert.deepEqual(sessions, ["pending", "ready"]);
  assert.deepEqual(fixture.calls.map((call) => call.action), ["createUpload", "PUT", "completeUpload"]);
  for (const call of fixture.calls) { assert.equal(call.init.redirect, "error"); assert.equal(call.init.credentials, "same-origin"); assert.equal(call.init.mode, "same-origin"); assert.equal(new Headers(call.init.headers).get("authorization"), "Bearer test-only"); }
  assert.equal(new Headers(fixture.calls[1].init.headers).get("content-type"), "application/octet-stream");
});
test("replaying the same requestId reuses ready without sending bytes again", async () => {
  const fixture = server(); const client = createUploadClient({ endpoint, fetch: fixture.fetcher });
  await client.uploadFile(makeFile(), { requestId: "attempt_one" });
  const result = await client.uploadFile(makeFile(), { requestId: "attempt_one" });
  assert.equal(fixture.counts().puts, 1); assert.equal(result.reused, true);
});
test("a lost PUT response queries once and completes only after confirmed ready", async () => {
  const fixture = server({ losePut: true }); const client = createUploadClient({ endpoint, fetch: fixture.fetcher });
  const result = await client.uploadFile(makeFile(), { requestId: "attempt_one" });
  assert.equal(result.file.id, "file_one");
  assert.deepEqual(fixture.calls.map((call) => call.action), ["createUpload", "PUT", "getUpload", "completeUpload"]);
});
test("an unresolved PUT preserves IDs and never polls or sends a second PUT", async () => {
  const fixture = server({ losePut: true, statusAfterLostPut: "uploading" }); const client = createUploadClient({ endpoint, fetch: fixture.fetcher });
  await assert.rejects(client.uploadFile(makeFile(), { requestId: "attempt_one" }), (error: unknown) => {
    assert.ok(error instanceof UploadClientError); assert.equal(error.code, "UPLOAD_RESULT_UNKNOWN"); assert.equal(error.recoverable, true);
    assert.equal(error.requestId, "attempt_one"); assert.equal(error.uploadId, "upload_one"); assert.equal(error.session?.status, "uploading"); assert.equal(error.stage, "uploading"); return true;
  });
  assert.deepEqual(fixture.calls.map((call) => call.action), ["createUpload", "PUT", "getUpload"]);
});
test("a lost initialization preserves requestId and an explicit retry reuses the same attempt", async () => {
  const fixture = server({ loseInit: true }); const client = createUploadClient({ endpoint, fetch: fixture.fetcher });
  await assert.rejects(client.uploadFile(makeFile(), { requestId: "attempt_one" }), (error: unknown) => { assert.ok(error instanceof UploadClientError); assert.equal(error.requestId, "attempt_one"); assert.equal(error.uploadId, undefined); assert.equal(error.code, "UPLOAD_RESULT_UNKNOWN"); return true; });
  assert.equal(fixture.calls.length, 1);
  await client.uploadFile(makeFile(), { requestId: "attempt_one" }); assert.equal(fixture.counts().puts, 1);
});
test("a lost complete response requires explicit completion retry and remains within one status query", async () => {
  const fixture = server({ losePut: true, loseComplete: true }); const client = createUploadClient({ endpoint, fetch: fixture.fetcher });
  await assert.rejects(client.uploadFile(makeFile(), { requestId: "attempt_one" }), (error: unknown) => { assert.ok(error instanceof UploadClientError); assert.equal(error.code, "UPLOAD_RESULT_UNKNOWN"); assert.equal(error.stage, "completing"); assert.equal(error.uploadId, "upload_one"); return true; });
  assert.equal(fixture.calls.filter((call) => call.action === "getUpload").length, 1); assert.equal(fixture.counts().completes, 1);
  assert.equal((await client.completeUpload("upload_one")).reused, true); assert.equal(fixture.counts().puts, 1);
});
test("upload SDK rejects external, ambiguous, test and mismatched upload URLs before PUT", async () => {
  for (const unsafeURL of ["https://outside.example" + uploadPath, "//outside.example" + uploadPath, uploadPath.replace("production", "test"), uploadPath.replace("upload_one", "upload_other"), uploadPath + "&extra=1", uploadPath.replace("/api/", "/api%2f"), uploadPath.replace("/api/", "/api\\"), uploadPath + "#fragment"]) {
    const fixture = server({ unsafeURL }); const client = createUploadClient({ endpoint, fetch: fixture.fetcher, headers: { authorization: "Bearer test-only" } });
    await assert.rejects(client.uploadFile(makeFile(), { requestId: "attempt_one" }), (error: unknown) => { assert.ok(error instanceof UploadClientError); assert.equal(error.code, "UNSAFE_UPLOAD_URL"); return true; });
    assert.equal(fixture.calls.length, 1); assert.equal(fixture.counts().puts, 0);
  }
});
test("upload SDK rejects malformed sessions and does not PUT to non-pending sessions", async () => {
  const bad = server({ malformedId: true });
  await assert.rejects(createUploadClient({ endpoint, fetch: bad.fetcher }).uploadFile(makeFile(), { requestId: "attempt_one" }));
  assert.equal(bad.counts().puts, 0);
  for (const initialStatus of ["uploading", "reconciling", "deleting", "deleted", "failed"]) {
    const fixture = server({ initialStatus });
    await assert.rejects(createUploadClient({ endpoint, fetch: fixture.fetcher }).uploadFile(makeFile(), { requestId: "attempt_one" }), (error: unknown) => { assert.ok(error instanceof UploadClientError); assert.equal(error.code, "UPLOAD_NOT_READY"); assert.equal(error.uploadId, "upload_one"); return true; });
    assert.equal(fixture.calls.length, 1);
  }
});
test("abort stops local transport without automatically cancelling or losing the session", async () => {
  const fixture = server({ abortPut: true }); const controller = new AbortController(); const client = createUploadClient({ endpoint, fetch: fixture.fetcher });
  await assert.rejects(client.uploadFile(makeFile(), { requestId: "attempt_one", signal: controller.signal, onStage: (value) => { if (value === "uploading") queueMicrotask(() => controller.abort()); } }), (error: unknown) => { assert.ok(error instanceof UploadClientError); assert.equal(error.code, "REQUEST_ABORTED"); assert.equal(error.uploadId, "upload_one"); assert.equal(error.requestId, "attempt_one"); return true; });
  assert.deepEqual(fixture.calls.map((call) => call.action), ["createUpload", "PUT"]);
  assert.equal((await client.cancelUpload("upload_one")).deleted, true);
});
test("the browser rejects cross-origin function endpoints while Node accepts an explicitly trusted origin", () => {
  assert.doesNotThrow(() => createUploadClient({ endpoint, fetch: server().fetcher }));
  assert.throws(() => createUploadClient({ endpoint: "https://user:password@cloudfn.example/f/file-upload" }));
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://cloudfn.example" } } });
  try { assert.doesNotThrow(() => createUploadClient({ endpoint: "/f/file-upload" })); assert.throws(() => createUploadClient({ endpoint: "https://outside.example/f/file-upload" })); }
  finally { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); }
});
const tenantEndpoint = "https://cloudfn.example/t/product-team/f/file-upload";
const tenantUploadPath = "/api/tenants/tenant_one/functions/fn_one/files/uploads/upload_one/content?environment=production";

test("tenant upload SDK locks the configured workspace and preserves lost-response recovery", async () => {
  const fixture = server({ uploadPath: tenantUploadPath, losePut: true, responseTenantId: "tenant_one" });
  const client = createUploadClient({ endpoint: tenantEndpoint, tenantId: "tenant_one", functionId: "fn_one", fetch: fixture.fetcher, headers: { authorization: "Bearer test-only" } });
  const result = await client.uploadFile(makeFile(), { requestId: "attempt_one" });
  assert.equal(result.file.id, "file_one");
  assert.deepEqual(fixture.calls.map((call) => call.action), ["createUpload", "PUT", "getUpload", "completeUpload"]);
  assert.equal(fixture.counts().puts, 1);
  assert.equal(fixture.calls[1].url, "https://cloudfn.example" + tenantUploadPath);
  for (const call of fixture.calls) { assert.equal(new URL(call.url).origin, "https://cloudfn.example"); assert.equal(call.init.redirect, "error"); }
});
test("canonical SDK rejects a different tenant, legacy fallback or mismatched function before sending bytes", async () => {
  for (const unsafeURL of [tenantUploadPath.replace("tenant_one", "tenant_other"), tenantUploadPath.replace("fn_one", "fn_other"), uploadPath, tenantUploadPath.replace("production", "test"), tenantUploadPath.replace("tenant_one", "tenant_one%2f.."), tenantUploadPath + "&tenant=tenant_other", "https://cloudfn.example" + tenantUploadPath]) {
    const fixture = server({ unsafeURL, uploadPath: tenantUploadPath });
    const client = createUploadClient({ endpoint: tenantEndpoint, tenantId: "tenant_one", functionId: "fn_one", fetch: fixture.fetcher });
    await assert.rejects(client.uploadFile(makeFile(), { requestId: "attempt_one" }), (error: unknown) => { assert.ok(error instanceof UploadClientError); assert.equal(error.code, "UNSAFE_UPLOAD_URL"); return true; });
    assert.equal(fixture.calls.length, 1); assert.equal(fixture.counts().puts, 0);
  }
});
test("canonical SDK rejects a mismatched trusted tenant response header", async () => {
  const fixture = server({ uploadPath: tenantUploadPath, responseTenantId: "tenant_other" });
  await assert.rejects(createUploadClient({ endpoint: tenantEndpoint, tenantId: "tenant_one", fetch: fixture.fetcher }).uploadFile(makeFile(), { requestId: "attempt_one" }), (error: unknown) => { assert.ok(error instanceof UploadClientError); assert.equal(error.code, "TENANT_MISMATCH"); return true; });
  assert.equal(fixture.calls.length, 1); assert.equal(fixture.counts().puts, 0);
});
test("tenant endpoints require explicit immutable scope and reject ambiguous paths", () => {
  assert.throws(() => createUploadClient({ endpoint: tenantEndpoint }), /tenantId/);
  assert.throws(() => createUploadClient({ endpoint, tenantId: "tenant_one" }));
  for (const invalid of [tenantEndpoint + "?environment=test", tenantEndpoint + "#invite=secret", tenantEndpoint.replace("product-team", "other/../product-team"), tenantEndpoint.replace("product-team", "other/%2e%2e/product-team"), tenantEndpoint.replace("/t/", "/t%2f"), tenantEndpoint.replace("https://", "https://user:password@")]) assert.throws(() => createUploadClient({ endpoint: invalid, tenantId: "tenant_one" }));
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://cloudfn.example" } } });
  try { assert.doesNotThrow(() => createUploadClient({ endpoint: "/t/product-team/f/file-upload", tenantId: "tenant_one" })); assert.throws(() => createUploadClient({ endpoint: tenantEndpoint.replace("cloudfn.example", "outside.example"), tenantId: "tenant_one" })); }
  finally { if (previous) Object.defineProperty(globalThis, "window", previous); else Reflect.deleteProperty(globalThis, "window"); }
});
test("a test-scoped published invocation only accepts upload bytes for the same tenant, function and environment", async () => {
  const testEndpoint = "https://cloudfn.example/api/tenants/tenant_one/functions/fn_one/invoke?environment=test";
  const testPath = tenantUploadPath.replace("production", "test");
  const fixture = server({ uploadPath: testPath, responseTenantId: "tenant_one" });
  const result = await createUploadClient({ endpoint: testEndpoint, fetch: fixture.fetcher }).uploadFile(makeFile(), { requestId: "attempt_one" });
  assert.equal(result.file.id, "file_one"); assert.equal(fixture.counts().puts, 1);
  const wrongEnvironment = server({ unsafeURL: tenantUploadPath });
  await assert.rejects(createUploadClient({ endpoint: testEndpoint, fetch: wrongEnvironment.fetcher }).uploadFile(makeFile(), { requestId: "attempt_one" }), (error: unknown) => { assert.ok(error instanceof UploadClientError); assert.equal(error.code, "UNSAFE_UPLOAD_URL"); return true; });
  assert.equal(wrongEnvironment.counts().puts, 0);
  assert.throws(() => createUploadClient({ endpoint: testEndpoint, tenantId: "tenant_other" }));
  assert.throws(() => createUploadClient({ endpoint: testEndpoint, functionId: "fn_other" }));
  assert.throws(() => createUploadClient({ endpoint: testEndpoint.replace("?environment=test", "") }));
  assert.throws(() => createUploadClient({ endpoint: testEndpoint + "&environment=production" }));
  assert.throws(() => createUploadClient({ endpoint: testEndpoint.replace("/invoke", "/test") }));
});
