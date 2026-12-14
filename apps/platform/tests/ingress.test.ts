import assert from "node:assert/strict";
import test from "node:test";
import { IngressGuard, ingressErrorBody, isFileTransferRoute } from "../lib/ingress";

test("ordinary requests and streaming transfers use independent bounded permits", () => {
  const guard = new IngressGuard({ httpInflightLimit: 1, fileTransferConcurrency: 1 });
  const http = guard.enter("http", "source-a");
  const file = guard.enter("file", "source-a");
  assert.ok(http.ok && file.ok);
  const httpBusy = guard.enter("http", "source-b");
  const fileBusy = guard.enter("file", "source-b");
  assert.ok(!httpBusy.ok && httpBusy.code === "HTTP_BUSY" && httpBusy.status === 503);
  assert.ok(!fileBusy.ok && fileBusy.code === "FILE_TRANSFER_BUSY");
  assert.deepEqual(guard.snapshot().inflight, { http: 1, file: 1 });
  file.release(200); file.release(500);
  assert.deepEqual(guard.snapshot().inflight, { http: 1, file: 0 });
  http.release();
  assert.deepEqual(guard.snapshot().inflight, { http: 0, file: 0 });
  assert.equal(guard.snapshot().completed, 2);
  assert.equal(guard.snapshot().responses.success, 1);
  assert.equal(guard.snapshot().responses.disconnected, 1);
});

test("pre-authentication rejection has trusted origin, request id and not-started state", () => {
  const guard = new IngressGuard({ httpInflightLimit: 1 });
  const held = guard.enter("http", "one"); assert.ok(held.ok);
  const rejected = guard.enter("http", "two"); assert.ok(!rejected.ok);
  assert.deepEqual(ingressErrorBody(rejected, "host-generated-id"), {
    error: { code: "HTTP_BUSY", message: rejected.message }, source: "cloudfn", requestId: "host-generated-id", executionState: "not_started",
  });
  assert.equal(rejected.retryAfter, 1);
  held.release(200);
});

test("source rates aggregate all routes and the table has a hard key bound", () => {
  let now = 59_500;
  const guard = new IngressGuard({ sourceKeysLimit: 2, sourceRequestsPerMinute: 2, globalRequestsPerMinute: 20, now: () => now });
  for (const kind of ["http", "file"] as const) { const result = guard.enter(kind, "one"); assert.ok(result.ok); result.release(200); }
  const limited = guard.enter("http", "one"); assert.ok(!limited.ok && limited.status === 429);
  assert.equal(limited.retryAfter, 1);
  const second = guard.enter("http", "two"); assert.ok(second.ok); second.release(401);
  const full = guard.enter("http", "three"); assert.ok(!full.ok && full.code === "INGRESS_SOURCE_LIMIT");
  assert.equal(guard.snapshot().rateSources, 2);
  now = 60_000;
  const fresh = guard.enter("http", "three"); assert.ok(fresh.ok); fresh.release(200);
  assert.equal(guard.snapshot().rateSources, 1);
});

test("global rate bounds distributed sources and malformed source identifiers do not increase cardinality", () => {
  const guard = new IngressGuard({ globalRequestsPerMinute: 2 });
  const first = guard.enter("http", "x".repeat(10_000)); assert.ok(first.ok); first.release(200);
  const second = guard.enter("http", ""); assert.ok(second.ok); second.release(200);
  assert.equal(guard.snapshot().rateSources, 1);
  const third = guard.enter("http", "other"); assert.ok(!third.ok && third.code === "INGRESS_RATE_LIMITED");
  assert.equal(guard.snapshot().rateSources, 1);
});

test("shutdown rejects new work while permits can drain exactly once", () => {
  const guard = new IngressGuard();
  const request = guard.enter("http", "one"); assert.ok(request.ok);
  guard.stop();
  const rejected = guard.enter("file", "two"); assert.ok(!rejected.ok && rejected.code === "SERVICE_STOPPING");
  request.release(200);
  assert.equal(guard.snapshot().inflight.http, 0);
  assert.equal(guard.snapshot().stopping, true);
});

test("response duration samples remain bounded and include time held by the consumer", () => {
  let now = 0;
  const guard = new IngressGuard({ enabled: false, now: () => now });
  for (let i = 0; i < 600; i++) {
    const result = guard.enter("http", "source"); assert.ok(result.ok);
    now += 7; result.release(200);
  }
  assert.deepEqual(guard.snapshot().latencyMs.http, { sampleCount: 512, windowSize: 512, p50: 7, p95: 7, p99: 7, max: 7 });
  assert.equal(guard.snapshot().latencyMs.file.sampleCount, 0);
});

test("explicit protection rollback does not create an unbounded source table", () => {
  const guard = new IngressGuard({ enabled: false, httpInflightLimit: 1, sourceKeysLimit: 1, globalRequestsPerMinute: 1 });
  const permits = Array.from({ length: 10 }, (_, i) => guard.enter("http", `source-${i}`));
  for (const permit of permits) { assert.ok(permit.ok); permit.release(200); }
  assert.equal(guard.snapshot().rateSources, 0);
  assert.equal(guard.snapshot().accepted, 10);
  const snapshot = guard.snapshot(); snapshot.limits.httpInflightLimit = 100;
  assert.equal(guard.snapshot().limits.httpInflightLimit, 1);
});

test("ingress rejects invalid configuration and classifies canonical/legacy file bytes only", () => {
  for (const options of [{ httpInflightLimit: 0 }, { fileTransferConcurrency: 65 }, { sourceKeysLimit: 65_537 }, { globalRequestsPerMinute: Infinity }, { sourceRequestsPerMinute: 1.5 }]) assert.throws(() => new IngressGuard(options), /INVALID_INGRESS/);
  assert.equal(isFileTransferRoute("/api/functions/f/files/uploads/u/content/", "PUT"), true);
  assert.equal(isFileTransferRoute("/api/tenants/t/functions/f/files/id/content", "GET"), true);
  assert.equal(isFileTransferRoute("/api/tenants/t/functions/f/files/id/content///", "HEAD"), true);
  assert.equal(isFileTransferRoute("/api/functions/f/files/uploads/u/content", "GET"), false);
  assert.equal(isFileTransferRoute("/api/functions/f/files", "GET"), false);
  assert.equal(isFileTransferRoute("/f/file-upload", "POST"), false);
});
