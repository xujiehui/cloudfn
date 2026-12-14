import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { SandboxPool } from "./sandbox-pool";
import type { JsonValue, SandboxInput } from "../lib/sandbox-types";

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const input = (code: string, extra: Partial<SandboxInput> = {}): SandboxInput => ({ code, event: {}, invocationId: "pool-test", functionName: "test", version: 1, ...extra });
const hello = input('export function handler() { return "healthy"; }');
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const faults = new URL("./test-fixtures/sandbox-pool-faults.mjs", import.meta.url);
const bootStall = new URL("./test-fixtures/sandbox-pool-boot-stall.mjs", import.meta.url);
const bootFailure = new URL("./test-fixtures/sandbox-pool-boot-failure.mjs", import.meta.url);

test("prewarmed real worker reuses the engine but creates fresh module/global/prototype state", async () => {
  const pool = new SandboxPool(1);
  try {
    await pool.ready();
    const threadId = pool.snapshot().slots[0].threadId;
    const program = input(`let count = 0; export function handler() {
      globalThis.previousOwner = "OWNER_SECRET"; Array.prototype.previousScope = "SCOPE_SECRET";
      return ++count;
    }`);
    const first = await pool.execute(program);
    const second = await pool.execute(program);
    const fresh = await pool.execute(input('export function handler() { return {global:typeof previousOwner, prototype:typeof [].previousScope}; }'));
    assert.equal(first.output, 1); assert.equal(second.output, 1);
    assert.deepEqual(fresh.output, { global: "undefined", prototype: "undefined" });
    assert.equal(pool.snapshot().slots[0].threadId, threadId);
    assert.equal(pool.snapshot().workersStarted, 1); assert.equal(pool.snapshot().tasksCompleted, 3);
    assert.equal(first.metrics?.engineCold, false); assert.equal(first.metrics?.workerReused, false);
    assert.equal(first.metrics?.engineInitMs, 0); assert.equal(first.metrics?.workerInitMs, 0);
    assert.equal(second.metrics?.engineCold, false); assert.equal(second.metrics?.workerReused, true);
    assert.equal(second.metrics?.validationCacheHit, true);
    for (const result of [first, second, fresh]) {
      assert.equal(result.metrics?.clock, "monotonic");
      assert.ok(Number.isFinite(result.metrics?.adapterTotalMs));
      assert.ok((result.metrics?.adapterTotalMs ?? -1) >= (result.metrics?.vmTotalMs ?? 0));
    }
    assert.doesNotMatch(JSON.stringify(pool.snapshot()), /OWNER_SECRET|SCOPE_SECRET|invocationId|functionName|code/);
  } finally { await pool.shutdown(); }
});

test("old execute API reserves capacity while starting and attributes only its own ready wait", async () => {
  const pool = new SandboxPool(2);
  try {
    const first = pool.execute(hello); const second = pool.execute(hello);
    const started = performance.now(); const denied = await pool.execute(hello);
    assert.equal(denied.error?.code, "EXECUTION_BUSY"); assert.ok(performance.now() - started < 300);
    assert.equal(pool.snapshot().busy, 2);
    const results = await Promise.all([first, second]);
    for (const result of results) { assert.equal(result.output, "healthy"); assert.equal(result.metrics?.engineCold, true); assert.ok((result.metrics?.workerInitMs ?? 0) > 0); }
    assert.equal(pool.snapshot().workersStarted, 2); assert.equal(pool.snapshot().ready, 2);
  } finally { await pool.shutdown(); }
});

test("same worker binds independent account/function/environment capabilities for every invocation", async () => {
  const pool = new SandboxPool(1); const seen: string[] = [];
  const program = `export async function handler(event, context) {
    try { context.environment = event.environment; } catch (_) {}
    const data = await context.storage.get("record");
    const file = await context.files.get("file_alpha");
    return { data, file, environment: context.environment };
  }`;
  try {
    await pool.ready(); const threadId = pool.snapshot().slots[0].threadId;
    for (const [owner, fn, environment] of [["owner-a", "fn-a", "test"], ["owner-b", "fn-b", "production"], ["owner-a", "fn-a", "production"]] as const) {
      const scope = owner + "/" + fn + "/" + environment;
      const result = await pool.execute(input(program, { functionName: fn, environment, event: { ownerId: "forged", environment: environment === "test" ? "production" : "test" } }), {
        storage: async () => { seen.push(scope); return { owner, fn, environment }; },
        files: async () => ({ id: "file_alpha", scope }),
      });
      assert.deepEqual(result.output, { data: { owner, fn, environment }, file: { id: "file_alpha", scope }, environment });
      assert.equal(pool.snapshot().slots[0].threadId, threadId);
    }
    assert.deepEqual(seen, ["owner-a/fn-a/test", "owner-b/fn-b/production", "owner-a/fn-a/production"]);
    const disabled = await pool.execute(input('export async function handler(e,c) { return await c.files.get("file_alpha"); }'));
    assert.equal(disabled.error?.code, "FILE_STORAGE_UNAVAILABLE");
  } finally { await pool.shutdown(); }
});

test("late old RPC success/error cannot settle a new job or submit detached mutations", async () => {
  const pool = new SandboxPool(1); let writes = 0;
  try {
    await pool.ready(); const threadId = pool.snapshot().slots[0].threadId;
    for (const outcome of ["resolve", "reject"] as const) {
      const old = deferred<JsonValue>();
      const prior = await pool.execute(input('export function handler(e,c) { c.storage.get("old").then(()=>c.storage.set("late",true)); return "old-done"; }'), {
        storage: request => { if (request.op === "set") writes++; return old.promise; },
      });
      assert.equal(prior.output, "old-done");
      const entered = deferred<void>(); const next = deferred<JsonValue>(); let settled = false;
      const current = pool.execute(input('export async function handler(e,c) { return await c.storage.get("new"); }'), { storage: () => { entered.resolve(); return next.promise; } }).then(value => { settled = true; return value; });
      await entered.promise;
      if (outcome === "resolve") old.resolve("OLD_OWNER_SECRET"); else old.reject(new Error("OLD_OWNER_SECRET"));
      await pause(15); assert.equal(settled, false); assert.equal(writes, 0);
      next.resolve("new-owner-value"); assert.equal((await current).output, "new-owner-value");
      assert.equal(pool.snapshot().slots[0].threadId, threadId);
    }
  } finally { await pool.shutdown(); }
});

test("capability call counts and pending registries reset across reused jobs", async () => {
  const pool = new SandboxPool(1); let calls = 0;
  try {
    await pool.ready();
    for (let run = 0; run < 3; run++) {
      const result = await pool.execute(input('export async function handler(e,c) { for(let i=0;i<20;i++) await c.storage.get("x"); return 20; }'), { storage: async () => { calls++; return null; } });
      assert.equal(result.output, 20);
    }
    assert.equal(calls, 60); assert.equal(pool.snapshot().workersStarted, 1);
  } finally { await pool.shutdown(); }
});

test("hard deadline destroys a stalled real worker and installs a clean replacement", async () => {
  const pool = new SandboxPool(1, 90); const late = deferred<JsonValue>(); let calls = 0;
  try {
    await pool.ready(); const oldThread = pool.snapshot().slots[0].threadId;
    const failed = await pool.execute(input('export async function handler(e,c) { return await c.storage.get("stalled"); }'), { storage: () => { calls++; return late.promise; } });
    assert.equal(calls, 1); assert.equal(failed.error?.code, "HARD_TIMEOUT"); assert.ok(failed.durationMs < 1500);
    await pool.ready(); assert.notEqual(pool.snapshot().slots[0].threadId, oldThread); assert.equal(pool.snapshot().workersStarted, 2);
    late.resolve("OLD_OWNER_SECRET"); const healthy = await pool.execute(hello);
    assert.equal(healthy.output, "healthy"); assert.equal(healthy.metrics?.workerReused, false);
  } finally { await pool.shutdown(); }
});

test("native thread exit/error and non-reusable completion each retire and replenish exactly one slot", async () => {
  const pool = new SandboxPool(1, 1000, { workerURL: faults });
  try {
    for (const effect of ["exit", "throw", "unusable"]) {
      await pool.ready(); const before = pool.snapshot();
      const result = await pool.execute(input("unused", { event: { effect } }));
      assert.equal(result.success, false); assert.ok(["RUNTIME_EXIT", "RUNTIME_ERROR"].includes(result.error?.code ?? ""));
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_NATIVE|test-fixtures|node_modules/);
      await pool.ready(); const after = pool.snapshot();
      assert.equal(after.workersStarted, before.workersStarted + 1); assert.notEqual(after.slots[0].threadId, before.slots[0].threadId);
      assert.equal((await pool.execute(hello)).output, "healthy");
    }
  } finally { await pool.shutdown(); }
});

test("hard deadline covers a blocked native worker independently of event-loop cooperation", async () => {
  const pool = new SandboxPool(1, 60, { workerURL: faults });
  try {
    await pool.ready(); const started = performance.now();
    const result = await pool.execute(input("unused", { event: { effect: "block" } }));
    assert.equal(result.error?.code, "HARD_TIMEOUT"); assert.ok(performance.now() - started < 1500);
    await pool.ready(); assert.equal((await pool.execute(hello)).output, "healthy");
  } finally { await pool.shutdown(); }
});

test("healthy workers rotate at a bounded task count without losing the completed result", async () => {
  const pool = new SandboxPool(1, 6000, { maxTasksPerWorker: 2 });
  try {
    await pool.ready(); const oldThread = pool.snapshot().slots[0].threadId;
    assert.equal((await pool.execute(hello)).output, "healthy");
    assert.equal((await pool.execute(hello)).output, "healthy");
    await pool.ready(); assert.notEqual(pool.snapshot().slots[0].threadId, oldThread);
    const next = await pool.execute(hello); assert.equal(next.output, "healthy"); assert.equal(next.metrics?.workerReused, false);
    assert.equal(pool.snapshot().workersStarted, 2); assert.equal(pool.snapshot().workersRetired, 1);
  } finally { await pool.shutdown(); }
});

test("startup failures/timeouts close the pool without unbounded automatic retries", async () => {
  for (const workerURL of [bootFailure, bootStall]) {
    const pool = new SandboxPool(1, 6000, { workerURL, startupTimeoutMs: 120 });
    try {
      const started = performance.now();
      await assert.rejects(pool.ready(), /RUNTIME_INIT_FAILED|RUNTIME_INIT_TIMEOUT/);
      await pool.shutdown(); await pause(15);
      assert.ok(performance.now() - started < 1500); assert.equal(pool.snapshot().workersStarted, 1); assert.equal(pool.snapshot().slots.length, 0);
      assert.equal(pool.snapshot().closed, true); assert.equal((await pool.execute(hello)).success, false);
    } finally { await pool.shutdown(); }
  }
});

test("a job deadline includes startup wait and shutdown prevents replacement races", async () => {
  const waiting = new SandboxPool(1, 30, { workerURL: bootStall, startupTimeoutMs: 1000 });
  try {
    const result = await waiting.execute(hello); assert.equal(result.error?.code, "HARD_TIMEOUT"); assert.ok(result.durationMs < 1500);
    await waiting.shutdown(); const count = waiting.snapshot().workersStarted; await pause(25);
    assert.equal(waiting.snapshot().workersStarted, count); assert.equal(waiting.snapshot().slots.length, 0);
  } finally { await waiting.shutdown(); }
  const pool = new SandboxPool(1); const entered = deferred<void>(); const pending = deferred<JsonValue>();
  try {
    await pool.ready();
    const executing = pool.execute(input('export async function handler(e,c) { return await c.storage.get("wait"); }'), { storage: () => { entered.resolve(); return pending.promise; } });
    await entered.promise; await pool.shutdown();
    assert.equal((await executing).error?.code, "SERVICE_STOPPING"); pending.resolve("late"); await pause(15);
    assert.equal(pool.snapshot().closed, true); assert.equal(pool.snapshot().workersStarted, 1); assert.equal(pool.snapshot().slots.length, 0);
    assert.equal((await pool.execute(hello)).error?.code, "SERVICE_STOPPING");
    assert.equal((await pool.validate(hello.code)).error?.code, "SERVICE_STOPPING");
  } finally { await pool.shutdown(); }
});

test("host-only signal/finalizer are not cloned into jobs and cancelled calls never reserve a worker", async () => {
  const pool = new SandboxPool(1); let closed = 0;
  try {
    await pool.ready();
    const live = new AbortController();
    const success = await pool.execute(hello, undefined, { signal: live.signal, closeCapabilities: () => { closed++; } });
    assert.equal(success.output, "healthy"); assert.equal(success.executionState, "completed"); assert.equal(closed, 1);
    const before = pool.snapshot(); live.abort();
    const cancelled = await pool.execute(hello, undefined, { signal: live.signal, closeCapabilities: () => { closed++; } });
    assert.equal(cancelled.error?.code, "EXECUTION_CANCELLED"); assert.equal(cancelled.executionState, "not_started");
    assert.equal(pool.snapshot().tasksCompleted, before.tasksCompleted); assert.equal(pool.snapshot().workersRetired, before.workersRetired);
    assert.equal(closed, 2);
  } finally { await pool.shutdown(); }
});

test("cancelling active host I/O closes capabilities before worker termination and isolates late completions", async () => {
  const pool = new SandboxPool(1); const controller = new AbortController(); const pending = deferred<JsonValue>(); const entered = deferred<void>();
  let closed = 0; let writes = 0; let retiredWhenClosed = -1;
  try {
    await pool.ready(); const thread = pool.snapshot().slots[0].threadId;
    const running = pool.execute(input('export async function handler(e,c) { await c.storage.get("wait"); await c.storage.set("late",true); return "bad"; }'), {
      storage: request => { if (request.op === "set") writes++; entered.resolve(); return pending.promise; },
    }, { signal: controller.signal, closeCapabilities: () => { closed++; retiredWhenClosed = pool.snapshot().workersRetired; } });
    await entered.promise; controller.abort();
    const result = await running;
    assert.equal(result.error?.code, "EXECUTION_CANCELLED"); assert.equal(result.executionState, "unknown");
    assert.equal(closed, 1); assert.equal(retiredWhenClosed, 0);
    await pool.ready(); assert.notEqual(pool.snapshot().slots[0].threadId, thread);
    pending.resolve("old-secret"); assert.equal((await pool.execute(hello)).output, "healthy");
    assert.equal(writes, 0);
  } finally { await pool.shutdown(); }
});

test("cancellation during worker startup proves the invocation never started", async () => {
  const pool = new SandboxPool(1, 6000, { workerURL: bootStall, startupTimeoutMs: 1000 });
  const controller = new AbortController(); let closed = 0;
  try {
    const executing = pool.execute(hello, undefined, { signal: controller.signal, closeCapabilities: () => { closed++; } });
    controller.abort(); const result = await executing;
    assert.equal(result.error?.code, "EXECUTION_CANCELLED"); assert.equal(result.executionState, "not_started"); assert.equal(closed, 1);
  } finally { await pool.shutdown(); }
});

test("a host abort terminates blocked native execution without guest cooperation", async () => {
  const pool = new SandboxPool(1, 6000, { workerURL: faults }); const controller = new AbortController();
  try {
    await pool.ready();
    const running = pool.execute(input("unused", { event: { effect: "block" } }), undefined, { signal: controller.signal });
    await pause(20); const started = performance.now(); controller.abort();
    const result = await running;
    assert.equal(result.error?.code, "EXECUTION_CANCELLED"); assert.equal(result.executionState, "unknown");
    assert.ok(performance.now() - started < 1500);
    await pool.ready(); assert.equal((await pool.execute(hello)).output, "healthy");
  } finally { await pool.shutdown(); }
});
