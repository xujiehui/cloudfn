import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(realpathSync(resolve(project, "node_modules/wrangler/package.json")));
const { Miniflare } = require("miniflare");
const { build } = require("esbuild");

// All fixture identity, gates, cancellation and metrics routes below exist only
// in this transient test bundle. Production uses the Sites trusted identity.
const built = await build({ stdin: { contents: `
  import { handleTenantService } from ${JSON.stringify(resolve(project, "lib/tenant-gateway.ts"))};
  import { executeCloudflare, validateCloudflare, CLOUDFLARE_EXECUTION_CONCURRENCY } from ${JSON.stringify(resolve(project, "lib/cloudflare-sandbox.ts"))};
  import { ExecutionScheduler } from ${JSON.stringify(resolve(project, "lib/execution-scheduler.ts"))};
  import { IngressGuard } from ${JSON.stringify(resolve(project, "lib/ingress.ts"))};
  import { handleHostedAdmission } from ${JSON.stringify(resolve(project, "lib/hosted-admission.ts"))};
  import { d1Database } from ${JSON.stringify(resolve(project, "lib/database.ts"))};
  const scheduler = new ExecutionScheduler({capacity:CLOUDFLARE_EXECUTION_CONCURRENCY,maxQueueWaitMs:500});
  const ingress = new IngressGuard({sourceRequestsPerMinute:6000});
  const holds = new Map();
  const cancellations = new Map();
  let dispatched = 0;
  export default { async fetch(original, env) {
    const url = new URL(original.url);
    if (url.pathname === '/_fixture/metrics') return Response.json({scheduler:scheduler.snapshot(),ingress:ingress.snapshot(),holds:[...holds.keys()],dispatched});
    if (url.pathname.startsWith('/_fixture/release/')) {
      const name = url.pathname.slice('/_fixture/release/'.length);
      const release = holds.get(name); if (release) release();
      return Response.json({released:!!release});
    }
    if (url.pathname.startsWith('/_fixture/cancel/')) {
      const notify = cancellations.get(url.pathname.slice('/_fixture/cancel/'.length));
      notify?.(true); return Response.json({cancelled:!!notify});
    }
    let request = original;
    let closeCancellation;
    const cancelId = request.headers.get('x-fixture-cancel');
    if (cancelId) {
      const controller = new AbortController();
      const cancellation = new Promise(resolve => { closeCancellation = resolve; cancellations.set(cancelId,resolve); });
      // Another request sends only a primitive notification. The owning request
      // must abort its own Request/Signal (workerd enforces this I/O boundary).
      cancellation.then(cancel => { if(cancel)controller.abort(); });
      request = new Request(request,{signal:controller.signal});
    }
    const requestId = crypto.randomUUID();
    try { return await handleHostedAdmission(request,{guard:ingress,sourceKey:'dispatch',requestId,handle: async bounded => {
      dispatched++;
      return handleTenantService(bounded,{db:d1Database(env.DB),scheduler,requestId,deploymentMode:'hosted',
        identity:{issuer:'fixture:trusted-platform',subject:'operator'},validate:validateCloudflare,
        async execute(input,capabilities,options) {
          const hold = request.headers.get('x-fixture-hold');
          const storage = async operation => {
            if (hold && operation.op==='get' && operation.key==='gate') {
              await new Promise(resolve => {
                const finish=()=>{holds.delete(hold);options.signal?.removeEventListener('abort',finish);resolve();};
                holds.set(hold,finish); options.signal?.addEventListener('abort',finish,{once:true});
                if(options.signal?.aborted)finish();
              });
            }
            return capabilities.storage(operation);
          };
          return executeCloudflare(input,{...capabilities,storage},options);
        }});
    }}); } finally { if(cancelId){cancellations.delete(cancelId);closeCancellation(false);} }
  }};`, loader: "ts", resolveDir: project }, bundle: true, write: false,
  format: "esm", platform: "browser", target: "es2022", logLevel: "silent", external: ["node:*", "fs", "path"],
  plugins: [{ name: "wasm-runtime-module", setup(builder) { builder.onResolve({ filter: /\.wasm$/ }, () => ({ path: "./quickjs.wasm", external: true })); } }],
});
const wasm = await readFile(resolve(project, "vendor/quickjs.wasm"));
const workerOptions = name => ({ name, modules: [
  { type: "ESModule", path: resolve(project, `${name}-concurrency-worker.mjs`), contents: built.outputFiles[0].text },
  { type: "CompiledWasm", path: resolve(project, "quickjs.wasm"), contents: wasm },
], compatibilityDate: "2026-05-15", compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
  d1Databases: { DB: "c355f703-9000-4000-8000-000000000007" },
});
const runtime = new Miniflare({ workers: [workerOptions("alpha"), workerOptions("beta")] });
const workers = {};
async function call(path, { method = "GET", json, headers = {}, worker = "alpha" } = {}) {
  const fetcher = workers[worker] ??= await runtime.getWorker(worker);
  return fetcher.fetch("https://concurrency.test" + path, { method, headers: { ...(json === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }) });
}
async function data(path, options, expected = 200) {
  const response = await call(path, options); const text = await response.text();
  assert.equal(response.status, expected, `${path}: ${text}`);
  return text ? JSON.parse(text) : null;
}
async function until(predicate, worker = "alpha") {
  for (let attempt = 0; attempt < 100; attempt++) {
    const metrics = await data("/_fixture/metrics", { worker });
    if (predicate(metrics)) return metrics;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("Fixture did not reach the expected admission state");
}
const code = `export async function handler(event,context) {
  await context.storage.get("gate");
  if(event.body?.key) await context.storage.set(event.body.key,{committed:true},{ifRevision:null});
  return {ok:true,environment:context.environment};
}`;
const active = [];
try {
  const db = await runtime.getD1Database("DB", "alpha");
  for (const name of (await readdir(resolve(project, "drizzle"))).filter(name => /^\d.*\.sql$/.test(name)).sort()) {
    for (const statement of (await readFile(resolve(project, "drizzle", name), "utf8")).split("--> statement-breakpoint")) if (statement.trim()) await db.prepare(statement.trim()).run();
  }
  async function setup(slug) {
    const tenant = (await data("/api/tenants", { method: "POST", json: { name: slug, slug } }, 201)).tenant;
    const base = `/api/tenants/${tenant.id}`;
    const fn = (await data(base + "/functions", { method: "POST", json: { name: "queue-io", code } }, 201)).function;
    await data(`${base}/functions/${fn.id}/publish`, { method: "POST", json: {} }, 201);
    const key = await data(base + "/keys", { method: "POST", json: { name: "Integration key", functionIds: [fn.id], environments: ["production"], scopes: ["functions:invoke"] } }, 201);
    return { tenant, fn, path: `${base}/functions/${fn.id}/invoke`, headers: { authorization: `Bearer ${key.token}` } };
  }
  const a = await setup("queue-tenant-a"); const b = await setup("queue-tenant-b");
  const invoke = (item, extra = {}) => call(item.path, { method: "POST", json: extra.json ?? {}, ...extra, headers: { ...item.headers, ...extra.headers } });

  // A releases capacity. Queued B must resume in B's own workerd I/O context,
  // even after A's response has been completely consumed by the client.
  const first = invoke(a, { headers: { "x-fixture-hold": "first" } });
  const second = invoke(a, { headers: { "x-fixture-hold": "second" } });
  active.push(first, second);
  await until(m => m.holds.length === 2);
  const queued = invoke(b, { headers: { "x-fixture-hold": "queued" }, json: { key: "after-other-request-ended" } }); active.push(queued);
  await until(m => m.scheduler.queued === 1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM tenant_execution_leases").first()).count, 2);
  await data("/_fixture/release/first");
  assert.equal((await first).status, 200); await (await first).text();
  await until(m => m.holds.includes("queued"));
  await data("/_fixture/release/queued");
  const queuedResponse = await queued;
  assert.equal(queuedResponse.status, 200, await queuedResponse.clone().text());
  assert.equal((await queuedResponse.json()).ok, true);
  assert.equal(queuedResponse.headers.get("x-cloudfn-execution-state"), "completed");
  assert.ok(Number(queuedResponse.headers.get("x-cloudfn-queue-wait-ms")) > 0);
  assert.ok(await db.prepare("SELECT 1 FROM function_data WHERE function_id=? AND key='after-other-request-ended'").bind(b.fn.id).first());
  await data("/_fixture/release/second"); await (await second).text();
  await until(m => m.scheduler.active === 0);

  // Two isolates keep the same distributed tenant cap. Lease contention waits
  // under the original queue deadline and does not amplify request rate tokens.
  const alpha = invoke(a, { headers: { "x-fixture-hold": "alpha-lease" } });
  const beta = invoke(a, { worker: "beta", headers: { "x-fixture-hold": "beta-lease" } }); active.push(alpha, beta);
  await Promise.all([until(m => m.holds.includes("alpha-lease")), until(m => m.holds.includes("beta-lease"), "beta")]);
  const beforeRate = await db.prepare("SELECT hits FROM rate_limits WHERE key=(SELECT storage_scope_id || ':invoke' FROM tenants WHERE id=?)").bind(a.tenant.id).first();
  const excess = invoke(a); active.push(excess);
  await until(m => m.scheduler.leaseDenied > 0);
  const rejected = await excess;
  assert.equal(rejected.status, 503); const rejection = await rejected.json();
  assert.equal(rejection.error.code, "QUEUE_TIMEOUT"); assert.equal(rejection.executionState, "not_started");
  assert.equal(rejected.headers.get("retry-after"), "1");
  const afterRate = await db.prepare("SELECT hits FROM rate_limits WHERE key=(SELECT storage_scope_id || ':invoke' FROM tenants WHERE id=?)").bind(a.tenant.id).first();
  assert.equal(afterRate.hits, beforeRate.hits + 1, "lease retries never debit the invocation quota twice");

  // A local cancellation control aborts the actual Request.signal handed to
  // the production gateway, so a cancelled queue entry cannot run later.
  const cancelled = invoke(a, { headers: { "x-fixture-cancel": "queued-cancel" }, json: { key: "must-not-exist" } }); active.push(cancelled);
  await until(m => m.scheduler.queued === 1);
  await data("/_fixture/cancel/queued-cancel");
  const cancelledResponse = await cancelled;
  // The hosted response stream itself is cancelled too; inspect status only.
  assert.equal(cancelledResponse.status, 499);
  await cancelledResponse.body?.cancel().catch(() => {});
  await data("/_fixture/release/alpha-lease"); await data("/_fixture/release/beta-lease", { worker: "beta" });
  await (await alpha).text(); await (await beta).text();
  await until(m => m.scheduler.active === 0 && m.scheduler.queued === 0);
  assert.equal(await db.prepare("SELECT 1 FROM function_data WHERE function_id=? AND key='must-not-exist'").bind(a.fn.id).first(), null);
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM tenant_execution_leases").first()).count, 0);

  const before = (await data("/_fixture/metrics")).dispatched;
  const oversized = await call("/api/functions", { method: "POST", json: { x: "x".repeat(196_609) } });
  assert.equal(oversized.status, 413); await oversized.text();
  assert.equal((await data("/_fixture/metrics")).dispatched, before, "body rejection is before the identity/database callback");
  console.log("Cloudflare concurrency integration passed: real workerd + D1; original-request I/O after cross-request queue wake; scoped API keys; cross-isolate leases and bounded retry; one rate debit; queued cancellation; trusted execution state; pre-database body rejection.");
} finally {
  for (const worker of ["alpha", "beta"]) {
    try { for (const hold of (await data("/_fixture/metrics", { worker })).holds) await data("/_fixture/release/" + hold, { worker }); } catch { /* dispose below */ }
  }
  await Promise.allSettled(active);
  await runtime.dispose();
}
