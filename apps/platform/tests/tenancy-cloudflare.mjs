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

// These fixture identities and hold controls exist only in this in-memory test
// bundle. They are never part of the Site or self-host production entry points.
const built = await build({ stdin: { contents: `
  import { handleTenantService } from ${JSON.stringify(resolve(project, "lib/tenant-gateway.ts"))};
  import { executeCloudflare, validateCloudflare } from ${JSON.stringify(resolve(project, "lib/cloudflare-sandbox.ts"))};
  import { R2FileStore } from ${JSON.stringify(resolve(project, "lib/r2-file-store.ts"))};
  import { d1Database } from ${JSON.stringify(resolve(project, "lib/database.ts"))};
  const holds = new Map();
  const identities = {
    owner: {issuer:'sites',subject:'fixture-legacy-owner',legacyScopeId:'fixture-legacy-owner',displayName:'Fixture owner'},
    member: {issuer:'fixture:oidc',subject:'member',displayName:'Fixture member',email:'member@example.test',emailVerified:true},
    outsider: {issuer:'fixture:oidc',subject:'outsider',displayName:'Fixture outsider'}
  };
  export default { async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/_fixture/holds') return Response.json([...holds.keys()]);
    if (url.pathname.startsWith('/_fixture/release/')) {
      const name = url.pathname.slice('/_fixture/release/'.length);
      const release = holds.get(name); if (release) {holds.delete(name);release();}
      return Response.json({released:!!release});
    }
    const identity = identities[request.headers.get('x-fixture-user') ?? 'owner'];
    return handleTenantService(request, {db:d1Database(env.DB),fileStore:new R2FileStore(env.FILES),
      identity,deploymentMode:'hosted',fileUploadsEnabled:true,validate:validateCloudflare,
      async execute(input, capabilities, options) {
        const hold = request.headers.get('x-fixture-hold');
        if (hold) await new Promise(resolve => holds.set(hold, resolve));
        return executeCloudflare(input, capabilities, options);
      }});
  }};`, loader: "ts", resolveDir: project }, bundle: true, write: false,
  format: "esm", platform: "browser", target: "es2022", logLevel: "silent",
  external: ["node:*", "fs", "path"],
  plugins: [{ name: "wasm-runtime-module", setup(builder) {
    builder.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./quickjs.wasm", external: true }));
  } }],
});
const wasm = await readFile(resolve(project, "vendor/quickjs.wasm"));
const workerOptions = name => ({ name, modules: [
  { type: "ESModule", path: resolve(project, `${name}-tenancy-worker.mjs`), contents: built.outputFiles[0].text },
  { type: "CompiledWasm", path: resolve(project, "quickjs.wasm"), contents: wasm },
], compatibilityDate: "2026-05-15", compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "c355f703-9000-4000-8000-000000000006" },
  r2Buckets: { FILES: "tenancy-shared-test-files" },
});
const runtime = new Miniflare({ workers: [workerOptions("alpha"), workerOptions("beta")] });
const workers = {};
const digest = value => createHash("sha256").update(value).digest("hex");

async function call(path, { method = "GET", json, bytes, headers = {}, user = "owner", worker = "alpha" } = {}) {
  const fetcher = workers[worker] ??= await runtime.getWorker(worker);
  return fetcher.fetch("http://tenancy.test" + path, { method,
    headers: { "x-fixture-user": user, ...(json === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(json === undefined ? bytes === undefined ? {} : { body: bytes } : { body: JSON.stringify(json) }),
  });
}
async function data(path, options, expected = 200) {
  const result = await call(path, options);
  const body = await result.text();
  assert.equal(result.status, expected, `${options?.method ?? "GET"} ${path}: ${body}`);
  return body ? JSON.parse(body) : null;
}
const uploadCode = `export async function handler(event, context) {
  const input = event.body ?? {};
  if (input.action === "create") return {statusCode:201,body:await context.files.createUpload(input.options)};
  if (input.action === "complete") {
    const session = await context.files.getUpload(input.uploadId);
    const file = await context.files.get(session.fileId);
    const record = await context.storage.set("file:" + file.id,{fileId:file.id},{ifRevision:null});
    return {file,record,environment:context.environment};
  }
  return {ok:true,environment:context.environment};
}`;

try {
  const db = await runtime.getD1Database("DB", "alpha");
  for (const name of (await readdir(resolve(project, "drizzle"))).filter(name => /^\d.*\.sql$/.test(name)).sort()) {
    for (const statement of (await readFile(resolve(project, "drizzle", name), "utf8")).split("--> statement-breakpoint")) {
      if (statement.trim()) await db.prepare(statement.trim()).run();
    }
  }
  const time = new Date().toISOString();
  const legacyCode = "export async function handler(event,context){return {legacy:await context.storage.get('before'),environment:context.environment}}";
  const legacyValue = JSON.stringify({ preserved: true });
  await db.prepare(`INSERT INTO functions (id,owner_id,name,draft_code,active_version,created_at,updated_at)
    VALUES ('legacy-function','fixture-legacy-owner','legacy-function',?,1,?,?)`).bind(legacyCode, time, time).run();
  await db.prepare("INSERT INTO function_versions (id,function_id,version,code,created_at) VALUES ('legacy-version','legacy-function',1,?,?)").bind(legacyCode, time).run();
  await db.prepare(`INSERT INTO function_data (owner_id,function_id,environment,key,value_json,revision,bytes,created_at,updated_at)
    VALUES ('fixture-legacy-owner','legacy-function','production','before',?,?,?,?,?)`).bind(legacyValue, randomUUID(), Buffer.byteLength(legacyValue), time, time).run();
  const owner = await data("/api/tenants");
  const member = await data("/api/tenants", { user: "member", worker: "beta" });
  const outsider = await data("/api/tenants", { user: "outsider" });
  const personal = owner.tenants.find(t => t.id === owner.defaultTenantId);
  const namespace = await db.prepare("SELECT storage_scope_id FROM tenants WHERE id = ?").bind(personal.id).first();
  assert.equal(namespace.storage_scope_id, "fixture-legacy-owner");
  const legacy = await data(`/t/${personal.slug}/f/legacy-function`);
  assert.equal(legacy.legacy.value.preserved, true);
  assert.equal((await data("/f/legacy-function")).legacy.value.preserved, true);
  await data(`/api/tenants/${personal.id}/functions`, { user: "member" }, 404);

  const tenant = (await data("/api/tenants", { method: "POST", json: { name: "D1 tenant team", slug: "d1-tenant-team" } }, 201)).tenant;
  const base = `/api/tenants/${tenant.id}`;
  const fn = (await data(`${base}/functions`, { method: "POST", json: { name: "tenant-upload", template: "blank" } }, 201)).function;
  await data(`${base}/functions/${fn.id}/publish`, { method: "POST", json: { code: uploadCode } }, 201);
  const invitation = await data(`${base}/invites`, { method: "POST", json: { role: "viewer", targetUserId: member.user.id } }, 201);
  await data("/api/tenant-invites/accept", { method: "POST", user: "outsider", json: { token: invitation.token } }, 403);
  assert.equal((await data("/api/tenant-invites/preview", { method: "POST", user: "member", json: { token: invitation.token }, worker: "beta" })).canAccept, true);
  const accepted = await data("/api/tenant-invites/accept", { method: "POST", user: "member", json: { token: invitation.token }, worker: "beta" });
  assert.equal(accepted.tenant.id, tenant.id);
  await data("/api/tenant-invites/accept", { method: "POST", user: "member", json: { token: invitation.token } }, 410);
  const viewerDetail = await data(`${base}/functions/${fn.id}`, { user: "member" });
  assert.equal(viewerDetail.function.draftCode, undefined);
  assert.deepEqual(viewerDetail.logs, []);
  assert.equal(viewerDetail.versions[0].code, undefined);
  await data(`${base}/functions/${fn.id}/test`, { method: "POST", user: "member", json: { event: {} } }, 403);
  await data(`${base}/members/${member.user.id}`, { method: "PATCH", json: { role: "developer" } });
  const tested = await data(`${base}/functions/${fn.id}/test`, { method: "POST", user: "member", worker: "beta", json: { event: {} } });
  assert.equal(tested.invocation.output.environment, "test");
  await data(`${base}/functions/${fn.id}/publish`, { method: "POST", user: "member", json: {} }, 403);
  await data(`${base}/functions/${fn.id}/storage?environment=production`, { user: "member" }, 403);
  await data(`${base}/functions/${fn.id}/storage?environment=test`, { user: "member" });
  await data(`/t/${tenant.slug}/f/tenant-upload`, { user: "member" }, 403);
  await data(`/api/tenants/${member.defaultTenantId}/functions/${fn.id}`, { user: "member" }, 404);

  const key = await data(`${base}/keys`, { method: "POST", json: { name: "D1 upload service", functionIds: [fn.id], environments: ["production"], scopes: ["functions:invoke", "files:upload", "files:read"] } }, 201);
  const bearer = { authorization: `Bearer ${key.token}` };
  assert.equal((await data(`/t/${tenant.slug}/f/tenant-upload`, { headers: bearer, worker: "beta" })).environment, "production");
  await data(`${base}/functions/${fn.id}/test`, { method: "POST", headers: bearer, json: {} }, 403);
  await data(`${base}/keys`, { headers: bearer }, 403);
  await data("/f/legacy-function", { headers: bearer }, 403);
  await data(`${base}/functions/${fn.id}/invoke?environment=test`, { method: "POST", headers: bearer, json: {} }, 403);
  const storedKey = await db.prepare("SELECT secret_hash FROM tenant_api_keys WHERE id = ?").bind(key.key.id).first();
  assert.equal(storedKey.secret_hash, digest(key.token));
  assert.equal(JSON.stringify(await data(`${base}/keys`)).includes(key.token), false);

  const bytes = randomBytes(128 * 1024 + 41);
  const session = await data(`/t/${tenant.slug}/f/tenant-upload`, { method: "POST", headers: bearer, worker: "beta", json: { action: "create", options: { name: "tenant-proof.bin", size: bytes.length, requestId: randomUUID() } } }, 201);
  assert.ok(session.uploadUrl.startsWith(`${base}/functions/${fn.id}/files/uploads/`), session.uploadUrl);
  await data(session.uploadUrl, { method: "PUT", bytes, user: "outsider" }, 404);
  const uploaded = await data(session.uploadUrl, { method: "PUT", bytes, headers: bearer, worker: "alpha" }, 201);
  assert.equal(uploaded.file.id, session.fileId);
  const completed = await data(`/t/${tenant.slug}/f/tenant-upload`, { method: "POST", headers: bearer, worker: "beta", json: { action: "complete", uploadId: session.uploadId } });
  assert.equal(completed.environment, "production");
  assert.ok(completed.file.downloadPath.startsWith(`${base}/functions/${fn.id}/files/`));
  const download = await call(completed.file.downloadPath, { headers: bearer });
  assert.equal(download.status, 200);
  assert.equal(digest(Buffer.from(await download.arrayBuffer())), digest(bytes));
  await data(completed.file.downloadPath.replace("environment=production", "environment=test"), { headers: bearer }, 403);
  const revokeResult = await data(`${base}/keys/${key.key.id}`, { method: "DELETE", worker: "beta" });
  assert.equal(revokeResult.ok, true);
  await data(`/t/${tenant.slug}/f/tenant-upload`, { headers: bearer }, 401);
  await data(completed.file.downloadPath, { headers: bearer, worker: "beta" }, 401);

  // Two independently instantiated workerd workers share this one D1 database.
  // Hold both admitted requests after the SQL lease commit, before guest startup.
  const holdA = call(`/t/${tenant.slug}/f/tenant-upload`, { headers: { "x-fixture-hold": "first" }, worker: "alpha" });
  const holdB = call(`/t/${tenant.slug}/f/tenant-upload`, { headers: { "x-fixture-hold": "second" }, worker: "beta" });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const [a, b] = await Promise.all([data("/_fixture/holds"), data("/_fixture/holds", { worker: "beta" })]);
      if (a.includes("first") && b.includes("second")) { ready = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(ready, true, "Both independent workers should hold an admitted execution");
    const leases = await db.prepare("SELECT COUNT(*) AS count FROM tenant_execution_leases WHERE tenant_id = ?").bind(tenant.id).first();
    assert.equal(leases.count, 2);
    const saturated = await data(`/t/${tenant.slug}/f/tenant-upload`, {}, 503);
    assert.equal(saturated.error.code, "EXECUTION_BUSY");
    // Another tenant's legacy function remains callable while this one is full.
    assert.equal((await data(`/t/${personal.slug}/f/legacy-function`, { worker: "beta" })).legacy.value.preserved, true);
  } finally {
    await Promise.all([data("/_fixture/release/first"), data("/_fixture/release/second", { worker: "beta" })]);
    const results = await Promise.all([holdA, holdB]);
    for (const result of results) assert.equal(result.status, 200, await result.text());
  }
  const remaining = await db.prepare("SELECT COUNT(*) AS count FROM tenant_execution_leases WHERE tenant_id = ?").bind(tenant.id).first();
  assert.equal(remaining.count, 0);
  const usage = await data(`${base}/usage`);
  assert.equal(usage.usage.fileBytes, bytes.length);
  const audit = await data(`${base}/audit`);
  for (const action of ["tenant.created", "invite.created", "invite.accepted", "member.role_changed", "key.created", "key.revoked"]) {
    assert.ok(audit.events.some(event => event.action === action), `D1 transactional audit missing ${action}`);
  }
  assert.equal(JSON.stringify(audit).includes(key.token), false);
  assert.equal(JSON.stringify(audit).includes(invitation.token), false);
  const invocationActors = await db.prepare("SELECT actor_id,actor_type,tenant_id FROM invocations WHERE function_id = ?").bind(fn.id).all();
  assert.ok(invocationActors.results.some(row => row.actor_type === "service_account" && row.tenant_id === tenant.id));
  assert.ok(invocationActors.results.some(row => row.actor_type === "user" && row.actor_id === member.user.id));
  await data(`${base}/members/${member.user.id}`, { method: "DELETE" });
  await data(`${base}/functions`, { user: "member", worker: "beta" }, 404);
  assert.notEqual(outsider.user.id, member.user.id);
  console.log("Tenant Cloudflare integration passed: two real workerd workers sharing D1/R2; immutable legacy namespace; trusted identities; target-bound single-use invitation; viewer/developer enforcement and test/production isolation; scoped hash-only API key and immediate cross-worker revocation; canonical tenant function and binary file upload/download with byte-for-byte verification; global SQL execution leases and cross-tenant capacity isolation; transactional secret-free audit and invocation actors.");
} finally { await runtime.dispose(); }
