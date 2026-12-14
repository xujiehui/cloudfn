import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID, createHash } from "node:crypto";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(realpathSync(resolve(project, "node_modules/wrangler/package.json")));
const { Miniflare } = require("miniflare");
const { build } = require("esbuild");
// Test-only fixture identity. This worker is never built into the hosted Site.
const built = await build({ stdin: { contents: `
  import { handleService } from ${JSON.stringify(resolve(project, "lib/service.ts"))};
  import { executeCloudflare, validateCloudflare } from ${JSON.stringify(resolve(project, "lib/cloudflare-sandbox.ts"))};
  import { R2FileStore } from ${JSON.stringify(resolve(project, "lib/r2-file-store.ts"))};
  import { d1Database } from ${JSON.stringify(resolve(project, "lib/database.ts"))};
  export default { async fetch(request,env) {
    return handleService(request,{db:d1Database(env.DB),fileStore:new R2FileStore(env.FILES),
      ownerId:request.headers.get('x-fixture-owner') ?? 'fixture-owner',deploymentMode:'hosted',
      fileUploadsEnabled:request.headers.get('x-fixture-uploads') !== 'false',
      execute:executeCloudflare,validate:validateCloudflare});
  }};`, loader: "ts", resolveDir: project },
  bundle: true, write: false, format: "esm", platform: "browser", target: "es2022", logLevel: "silent",
  external: ["node:*", "fs", "path"],
  plugins: [{ name: "wasm-runtime-module", setup(builder) {
    builder.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./quickjs.wasm", external: true }));
  } }],
});
const runtime = new Miniflare({
  modules: [
    { type: "ESModule", path: resolve(project, "function-upload-worker.mjs"), contents: built.outputFiles[0].text },
    { type: "CompiledWasm", path: resolve(project, "quickjs.wasm"), contents: await readFile(resolve(project, "vendor/quickjs.wasm")) },
  ],
  compatibilityDate: "2026-05-15", compatibilityFlags: ["nodejs_compat"], r2Buckets: ["FILES"], d1Databases: ["DB"],
});
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const code = `export async function handler(event, context) {
  const input = event.body ?? {};
  if (input.action === "create") {
    const session = await context.files.createUpload(input.options);
    return {statusCode:session.reused ? 200 : 201,body:session};
  }
  if (input.action === "status") return await context.files.getUpload(input.uploadId);
  if (input.action === "cancel") return await context.files.cancelUpload(input.uploadId);
  if (input.action === "complete") {
    const session = await context.files.getUpload(input.uploadId);
    if (session.status !== "ready") return {statusCode:409,body:{error:{code:"FILE_NOT_READY"}}};
    const file = await context.files.get(session.fileId);
    const record = await context.storage.set("file:" + file.id, {fileId:file.id}, {ifRevision:null});
    return {file,record,environment:context.environment};
  }
  return {statusCode:400,body:{error:{code:"BAD_ACTION"}}};
}`;
async function call(path, { method = "GET", json, bytes, headers = {} } = {}) {
  return runtime.dispatchFetch("http://function-upload.test" + path, { method,
    headers: { ...(json === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(json === undefined ? bytes === undefined ? {} : { body: bytes } : { body: JSON.stringify(json) }),
  });
}
async function data(path, options, expected = 200) {
  const result = await call(path, options); const text = await result.text();
  assert.equal(result.status, expected, text); return text ? JSON.parse(text) : null;
}
const invoke = (body, expected = 200, headers = {}) => data("/f/worker-upload", { method: "POST", json: body, headers }, expected);

try {
  const db = await runtime.getD1Database("DB");
  for (const name of (await readdir(resolve(project, "drizzle"))).filter(name => /^\d.*\.sql$/.test(name)).sort()) {
    for (const statement of (await readFile(resolve(project, "drizzle", name), "utf8")).split("--> statement-breakpoint")) {
      if (statement.trim()) await db.prepare(statement.trim()).run();
    }
  }
  const fn = (await data("/api/functions", { method: "POST", json: { name: "worker-upload", template: "blank" } }, 201)).function;
  // The real Workers clock is I/O-coarse. Reuse the engine and static validation,
  // but create a fresh guest context for each task and persist a before-log snapshot.
  const metricCode = "globalThis.counter=(globalThis.counter??0)+1;export function handler(){return {counter:globalThis.counter}}";
  for (let index = 0; index < 2; index++) {
    const measured = await data(`/api/functions/${fn.id}/test`, { method: "POST", json: { code: metricCode, event: {} } });
    const invocation = measured.invocation;
    assert.equal(invocation.status, "success");
    assert.deepEqual(invocation.output, { counter: 1 });
    const metrics = invocation.performance;
    assert.equal(metrics.version, 1);
    assert.equal(metrics.clock, "io-coarse");
    assert.equal(metrics.capturedAt, "before-log");
    assert.equal(metrics.execution.clock, "io-coarse");
    assert.equal(metrics.execution.engineCold, index === 0);
    assert.equal(metrics.execution.validationCacheHit, index > 0);
    for (const name of ["engineInitMs", "adapterTotalMs", "staticValidationMs", "sandboxInitMs", "moduleEvalMs", "handlerMs", "cleanupMs", "vmTotalMs"]) {
      assert.ok(Number.isFinite(metrics.execution[name]) && metrics.execution[name] >= 0, name);
    }
    assert.equal(metrics.database.calls, 2);
    assert.equal(metrics.database.statements, 2);
    assert.equal(metrics.completion.dbCalls, 3);
    assert.equal(metrics.completion.dbStatements, 5);
    assert.ok(metrics.completion.responseReadyMs >= metrics.timings.beforeLogMs);
  }
  const history = await data(`/api/functions/${fn.id}`);
  assert.equal(history.logs.length, 2);
  for (const log of history.logs) {
    assert.equal(log.performance.capturedAt, "before-log");
    assert.equal(log.performance.completion, undefined);
  }
  // Publishing must validate module syntax without running any user statement,
  // including top-level await or a namespace export named "then".
  for (const validationCode of [
    "export function handler(){return 2}",
    "export function handler(){return 3}",
    'throw new Error("must not run during publish"); export function handler(){return 1}',
    "while(true){} export function handler(){return 1}",
    "await new Promise(() => {}); export function handler(){return 1}",
    'await Promise.reject("must not run"); export function handler(){return 1}',
    "const metadata = import.meta; export default 1; export function handler(){return metadata.url}",
    "await 0; export function then(){while(true){}} export function handler(){return 1}",
    "#!/usr/bin/env node\nexport function handler(){return 1}",
  ]) {
    await data(`/api/functions/${fn.id}/publish`, { method: "POST", json: { code: validationCode } }, 201);
  }
  for (const invalidCode of [
    "export function handler( {",
    'import value from "unavailable"; export function handler(){return value}',
    'export async function handler(){return import("unavailable")}',
    "export const handler = 1",
  ]) {
    await data(`/api/functions/${fn.id}/publish`, { method: "POST", json: { code: invalidCode } }, 422);
  }
  await data(`/api/functions/${fn.id}/publish`, { method: "POST", json: { code } }, 201);
  const bytes = randomBytes(128 * 1024 + 41);
  const options = { name: "worker.bin", size: bytes.length, requestId: randomUUID() };
  const session = await invoke({ action: "create", options }, 201);
  assert.equal(session.status, "pending");
  assert.match(session.uploadUrl, /environment=production$/);
  assert.equal((await invoke({ action: "create", options })).uploadId, session.uploadId);
  await invoke({ action: "create", options: { ...options, environment: "test" } }, 400);
  await invoke({ action: "status", uploadId: session.uploadId }, 404, { "x-fixture-owner": "another-owner" });
  await data(`/api/functions/${fn.id}/files/uploads/${session.uploadId}?environment=test`, {}, 404);
  await invoke({ action: "complete", uploadId: session.uploadId }, 409);
  const uploaded = await data(session.uploadUrl, { method: "PUT", bytes }, 201);
  assert.equal(uploaded.file.id, session.fileId);
  const completed = await invoke({ action: "complete", uploadId: session.uploadId });
  assert.equal(completed.environment, "production");
  assert.equal(completed.record.key, "file:" + session.fileId);
  assert.equal(completed.file.size, bytes.length);
  const content = await call(completed.file.downloadPath);
  assert.equal(content.status, 200);
  assert.equal(digest(Buffer.from(await content.arrayBuffer())), digest(bytes));
  await invoke({ action: "cancel", uploadId: session.uploadId }, 409);

  const canceled = await invoke({ action: "create", options: { name: "cancel.bin", size: 2, requestId: randomUUID() } }, 201);
  assert.equal((await invoke({ action: "cancel", uploadId: canceled.uploadId })).deleted, true);
  assert.equal((await invoke({ action: "status", uploadId: canceled.uploadId })).status, "deleted");
  const debug = await data(`/api/functions/${fn.id}/test`, { method: "POST", json: { code,
    event: { body: { action: "create", options: { name: "debug.bin", size: 0, requestId: randomUUID() } } } } });
  assert.equal(debug.invocation.status, "success", JSON.stringify(debug));
  const debugSession = debug.invocation.output.body;
  assert.match(debugSession.uploadUrl, /environment=test$/);
  await invoke({ action: "status", uploadId: debugSession.uploadId }, 404);
  const disabled = await invoke({ action: "create", options: { name: "off.bin", size: 0, requestId: randomUUID() } }, 503, { "x-fixture-uploads": "false" });
  assert.equal(disabled.error.code, "FILE_UPLOADS_DISABLED");
  assert.equal((await invoke({ action: "status", uploadId: session.uploadId }, 200, { "x-fixture-uploads": "false" })).status, "ready");
  console.log("Cloudflare function upload passed: real workerd QuickJS WASM + D1 + R2, cold/reused engine metrics, validation cache, fresh contexts, coarse-clock stages, durable before-log snapshots, non-executing publish validation, published/debug session creation, identity and environment isolation, binary upload, shared storage completion, cancellation and disabled-upload behavior.");
} finally { await runtime.dispose(); }
