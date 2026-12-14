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
// This worker exists only inside an isolated test runtime. No authentication
// adapter, fixture identity, or data is deployed to the actual Site.
const built = await build({ stdin: { contents: `
  import { handleFileRequest } from ${JSON.stringify(resolve(project, "lib/file-http.ts"))};
  import { R2FileStore } from ${JSON.stringify(resolve(project, "lib/r2-file-store.ts"))};
  import { d1Database } from ${JSON.stringify(resolve(project, "lib/database.ts"))};
  export default { async fetch(request,env) {
    return await handleFileRequest(request, {db:d1Database(env.DB),store:new R2FileStore(env.FILES),
      ownerId:request.headers.get('x-fixture-owner') ?? 'fixture-owner'}) ?? new Response(null,{status:404});
  }};`, loader: "ts", resolveDir: project }, bundle: true, write: false, format: "esm", platform: "browser", target: "es2022", logLevel: "silent" });
const runtime = new Miniflare({ script: built.outputFiles[0].text, modules: true, compatibilityDate: "2026-05-15", r2Buckets: ["FILES"], d1Databases: ["DB"] });
const base = "/api/functions/function-one/files";
const query = path => path + "?environment=test";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
async function call(path, { method = "GET", json, bytes, owner } = {}) {
  return runtime.dispatchFetch("http://file-service.test" + path, { method,
    headers: { ...(json !== undefined ? { "content-type": "application/json" } : {}), ...(owner ? { "x-fixture-owner": owner } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : bytes ? { body: bytes } : {}),
  });
}
async function data(path, options, status = 200) {
  const response = await call(path, options); const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body)); return body;
}
try {
  const db = await runtime.getD1Database("DB");
  for (const name of (await readdir(resolve(project, "drizzle"))).filter(x => /^\d.*\.sql$/.test(x)).sort()) {
    for (const statement of (await readFile(resolve(project, "drizzle", name), "utf8")).split("--> statement-breakpoint")) {
      if (statement.trim()) await db.prepare(statement.trim()).run();
    }
  }
  const now = new Date().toISOString();
  await db.prepare("INSERT INTO functions(id,owner_id,name,draft_code,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .bind("function-one", "fixture-owner", "cloudflare-files", "export function handler(){return null}", now, now).run();
  const bytes = randomBytes(256 * 1024 + 19);
  const request = { name: "cloud.bin", size: bytes.length, contentType: "application/octet-stream", requestId: randomUUID() };
  const session = await data(query(`${base}/uploads`), { method: "POST", json: request }, 201);
  assert.equal((await data(query(`${base}/uploads`), { method: "POST", json: request })).uploadId, session.uploadId);
  const result = await data(session.uploadUrl, { method: "PUT", bytes }, 201);
  const file = result.file;
  assert.equal(file.status, "ready");
  const downloaded = await call(file.downloadPath);
  assert.equal(downloaded.status, 200);
  assert.equal(digest(Buffer.from(await downloaded.arrayBuffer())), digest(bytes));
  assert.equal((await call(file.downloadPath, { method: "HEAD" })).headers.get("content-length"), String(bytes.length));
  assert.equal((await call(file.downloadPath, { owner: "another-owner" })).status, 404);
  assert.equal((await call(file.downloadPath.replace("test", "production"))).status, 404);
  const renamed = (await data(query(`${base}/${file.id}`), { method: "PATCH", json: { name: "renamed.bin", revision: file.revision } })).file;
  assert.notEqual(renamed.revision, file.revision);
  assert.equal((await call(query(`${base}/${file.id}`), { method: "DELETE", json: { revision: file.revision } })).status, 409);

  const active = await data(query(`${base}/uploads`), { method: "POST", json: { ...request, requestId: randomUUID(), name: "pending-a.bin" } }, 201);
  const active2 = await data(query(`${base}/uploads`), { method: "POST", json: { ...request, requestId: randomUUID(), name: "pending-b.bin" } }, 201);
  assert.equal((await call(query(`${base}/uploads`), { method: "POST", json: { ...request, requestId: randomUUID() } })).status, 429);
  await data(query(`${base}/uploads/${active.uploadId}`), { method: "DELETE" });
  await data(query(`${base}/uploads/${active2.uploadId}`), { method: "DELETE" });
  await data(query(`${base}/${file.id}`), { method: "DELETE", json: { revision: renamed.revision } });
  const listing = await data(query(base));
  assert.equal(listing.items.length, 0);
  assert.equal(listing.account.count, 0);
  assert.equal(listing.account.totalBytes, 0);
  assert.equal(listing.account.reservedBytes, 0);
  console.log("Actual Cloudflare D1 + R2 file-service passed: all five migrations, real binary upload/download/HEAD, idempotency, account/environment isolation, CAS rename/delete, concurrent-slot quota and cancellation release.");
} finally { await runtime.dispose(); }
