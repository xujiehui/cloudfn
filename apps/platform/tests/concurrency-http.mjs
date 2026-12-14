import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { BENCHMARK_CODE, startIsolatedServer } from "../scripts/benchmark-concurrency.mjs";

// Full transport/auth/gateway/SQLite/compiled-Worker regression. Synthetic CPU
// work is used only in this isolated server, with the normal 1 s CPU budget.
const holdingCode = `export async function handler(event, context) {
  const body = event.body || {};
  const marker = String(body.marker);
  await context.storage.set("started:" + marker, { started: true }, { ifRevision: null });
  const end = Date.now() + Math.min(700, Number(body.holdMs) || 0);
  while (Date.now() < end) { Math.sqrt(12345); }
  await context.storage.set("finished:" + marker, { finished: true }, { ifRevision: null });
  return { ok: true, marker };
}`;

async function readResponse(response) { return { status: response.status, headers: response.headers, body: await response.json() }; }
async function waitFor(read, predicate, message, timeout = 3500) {
  const end = performance.now() + timeout;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await delay(25);
  } while (performance.now() < end);
  assert.fail(`${message}: ${JSON.stringify(value)}`);
}
async function stored(server, tenant, functionIndex, key) {
  return (await server.data(`${tenant.functions[functionIndex].path}/storage/item?environment=production&key=${encodeURIComponent(key)}`)).item;
}
function assertNotStarted(value, code) {
  assert.equal(value.status, 503, JSON.stringify(value.body));
  assert.equal(value.body.source, "cloudfn");
  assert.equal(value.body.executionState, "not_started");
  assert.equal(value.headers.get("x-cloudfn-execution-state"), "not_started");
  assert.equal(value.headers.get("x-cloudfn-response-source"), "platform");
  assert.equal(value.headers.get("retry-after"), "1");
  if (code) assert.equal(value.body.error.code, code);
}

async function executionScenario() {
  const server = await startIsolatedServer({ name: "concurrency-http", concurrency: 4,
    env: { EXECUTION_QUEUE_WAIT_MS: "200" } });
  try {
    const tenantA = await server.tenant({ codes: [holdingCode, holdingCode], keyCount: 2 });
    const tenantB = await server.tenant({ codes: [BENCHMARK_CODE] });
    // The admin endpoint is never exposed to a tenant API key or anonymous user.
    assert.equal((await server.request("/api/metrics", { token: tenantA.keys[0] })).status, 401);
    assert.equal((await server.request("/api/metrics", { token: null })).status, 401);
    const initial = await server.metrics();
    assert.equal(initial.pool.capacity, 4);

    const blockers = [0, 1].map(functionIndex => server.invoke(tenantA,
      { marker: `block-${functionIndex}`, holdMs: 700 }, { functionIndex, keyIndex: functionIndex }).then(readResponse));
    await waitFor(server.metrics, value => value.execution.executing === 2, "Two tenant executions did not start");
    const cancelled = new AbortController();
    const queuedCancel = server.invoke(tenantA, { marker: "cancelled-before-start" }, { signal: cancelled.signal })
      .then(readResponse, error => ({ aborted: cancelled.signal.aborted, error: error.name }));
    const queuedExpire = server.invoke(tenantA, { marker: "expired-before-start" }, { functionIndex: 1, keyIndex: 1 }).then(readResponse);
    const queued = await waitFor(server.metrics, value => value.execution.queued === 2, "Two waiting requests were not admitted");
    assert.equal(queued.execution.active, 2);
    assert.ok(queued.execution.queuedBytes > 0 && queued.execution.queuedBytes <= 2 * 1024 * 1024);
    const usage = await server.data(`${tenantA.root}/usage`);
    assert.equal(usage.usage.executions, 2, "Waiting requests must not consume distributed execution leases");

    // A different function/key remains within the same trusted tenant budget.
    const overflow = await server.invoke(tenantA, { marker: "rejected-before-start" }, { functionIndex: 1, keyIndex: 0 }).then(readResponse);
    assertNotStarted(overflow, "EXECUTION_BUSY");
    cancelled.abort();
    assert.equal((await queuedCancel).aborted, true);

    // A noisy tenant cannot occupy the other tenant's available execution slots.
    const other = await server.invoke(tenantB, { profile: "noop", seq: 42 }).then(readResponse);
    assert.equal(other.status, 200, JSON.stringify(other.body));
    assert.equal(other.body.seq, 42);
    const expired = await queuedExpire;
    assertNotStarted(expired, "QUEUE_TIMEOUT");
    for (const result of await Promise.all(blockers)) {
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.ok, true);
    }
    const drained = await waitFor(server.metrics, value => value.execution.active === 0 && value.execution.queued === 0, "Scheduler did not drain");
    assert.ok(drained.execution.queueExpired >= 1);
    assert.ok(drained.execution.cancelled >= 1);
    assert.equal((await server.data(`${tenantA.root}/usage`)).usage.executions, 0);
    for (const [functionIndex, marker] of [[0, "cancelled-before-start"], [1, "expired-before-start"], [1, "rejected-before-start"]]) {
      assert.equal(await stored(server, tenantA, functionIndex, `started:${marker}`), null, `${marker} must not execute later`);
      assert.equal(await stored(server, tenantA, functionIndex, `finished:${marker}`), null);
    }

    // Cancel after a confirmed committed first write. The earlier write stays;
    // cancellation closes future capabilities and terminates the running worker.
    const runningAbort = new AbortController();
    const running = server.invoke(tenantA, { marker: "cancelled-after-start", holdMs: 700 }, { signal: runningAbort.signal })
      .then(readResponse, error => ({ aborted: runningAbort.signal.aborted, error: error.name }));
    await waitFor(() => stored(server, tenantA, 0, "started:cancelled-after-start"), Boolean, "Running request did not commit its first marker");
    runningAbort.abort();
    assert.equal((await running).aborted, true);
    await waitFor(server.metrics, value => value.execution.active === 0 && value.pool.busy === 0, "Cancelled execution leaked a slot");
    assert.equal((await stored(server, tenantA, 0, "started:cancelled-after-start")).value.started, true);
    assert.equal(await stored(server, tenantA, 0, "finished:cancelled-after-start"), null, "Cancelled execution must not launch later writes");
    assert.equal((await server.data(`${tenantA.root}/usage`)).usage.executions, 0);
    const healthy = await server.invoke(tenantB, { profile: "read", seq: 43 }).then(readResponse);
    assert.equal(healthy.status, 200);
    assert.equal(healthy.body.result.answer, 42);
    console.log("PASS concurrency HTTP: tenant/key/function budgets, other-tenant service, queue expiry/cancellation, zero waiting leases, running cancellation and pool recovery");
  } finally { await server.stop(); }
}

function holdLogin(server) {
  const request = httpRequest(server.origin + "/auth/login", { method: "POST", headers: {
    origin: server.origin, "content-type": "application/x-www-form-urlencoded", "content-length": "1000",
  } });
  request.on("error", () => {});
  request.on("response", response => response.resume());
  request.flushHeaders(); request.write("token=");
  return request;
}

async function ingressScenario() {
  const server = await startIsolatedServer({ name: "ingress-http", concurrency: 1,
    env: { HTTP_INFLIGHT_LIMIT: "2", HTTP_BODY_TIMEOUT_MS: "2000", HTTP_BODY_IDLE_TIMEOUT_MS: "1000" } });
  const held = [];
  try {
    // A partial login form waits before DB identity/session work. Authentication
    // is deliberately absent: ingress must reject before attempting it.
    held.push(holdLogin(server), holdLogin(server));
    await waitFor(server.metrics, value => value.ingress.inflight.http === 2, "Ingress slots were not held");
    const blocked = await server.request("/api/tenants", { token: null }).then(readResponse);
    assert.equal(blocked.status, 503, JSON.stringify(blocked.body));
    assert.equal(blocked.body.error.code, "HTTP_BUSY");
    assert.equal(blocked.body.executionState, "not_started");
    assert.equal(blocked.body.source, "cloudfn");
    assert.equal(blocked.headers.get("retry-after"), "1");
    for (const request of held) request.destroy();
    const snapshot = await waitFor(server.metrics, value => value.ingress.inflight.http === 0, "Disconnected bodies retained ingress slots");
    assert.equal(snapshot.ingress.peaks.http, 2);
    assert.ok(snapshot.ingress.rejected.HTTP_BUSY >= 1);
    assert.equal(snapshot.execution.active, 0);
    assert.equal(snapshot.execution.queued, 0);
    assert.equal((await server.request("/api/tenants", { token: null })).status, 401, "After release, normal authentication runs again");
    console.log("PASS ingress HTTP: pre-authentication in-flight rejection, disconnected slow-body release, independent operator metrics");
  } finally { for (const request of held) request.destroy(); await server.stop(); }
}

async function sourceScenario() {
  const server = await startIsolatedServer({ name: "source-http", concurrency: 1, env: { HTTP_SOURCE_RATE_LIMIT_PER_MINUTE: "3" } });
  try {
    // Keep the small deterministic burst away from a fixed-minute rollover.
    if (Date.now() % 60_000 > 59_500) await delay(650);
    for (let i = 0; i < 3; i++) {
      const response = await server.request("/api/tenants", { token: null, headers: { "x-forwarded-for": `203.0.113.${i + 1}` } });
      assert.equal(response.status, 401); await response.arrayBuffer();
    }
    const denied = await server.request("/api/tenants", { token: null, headers: { "x-forwarded-for": "198.51.100.100" } }).then(readResponse);
    assert.equal(denied.status, 429);
    assert.equal(denied.body.error.code, "INGRESS_RATE_LIMITED");
    assert.equal(denied.body.executionState, "not_started");
    assert.ok(Number(denied.headers.get("retry-after")) >= 1);
    assert.equal((await server.metrics()).ingress.rateSources, 1, "Untrusted forwarding headers cannot invent rate-limit identities");
    console.log("PASS source HTTP: bounded source protection and ignored untrusted X-Forwarded-For");
  } finally { await server.stop(); }
}

await executionScenario();
await ingressScenario();
await sourceScenario();
