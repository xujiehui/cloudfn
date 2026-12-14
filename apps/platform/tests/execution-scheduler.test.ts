import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ExecutionScheduler, SchedulerError, type ReleaseExecutionLease, type ScheduledExecution, type SchedulerExecutionContext } from "../lib/execution-scheduler";

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
const request = (tenantId: string, overrides: Partial<ScheduledExecution<string>> = {}): ScheduledExecution<string> => ({
  tenantId, retainedBytes: 64, tryAcquire: async () => () => {}, execute: async () => tenantId, ...overrides,
});
const errorCode = (code: string, state = "not_started") => (error: unknown) => error instanceof SchedulerError && error.code === code && error.executionState === state;

test("scheduler reserves capacity synchronously before awaiting a database lease", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 2 });
  const leases = [deferred<ReleaseExecutionLease | null>(), deferred<ReleaseExecutionLease | null>()];
  let executed = 0; let released = 0;
  const first = scheduler.run(request("a", { tryAcquire: () => leases[0].promise, execute: async () => { executed++; return "a"; } }));
  const second = scheduler.run(request("b", { tryAcquire: () => leases[1].promise, execute: async () => { executed++; return "b"; } }));
  const third = scheduler.run(request("c"));
  assert.equal(scheduler.snapshot().active, 2); assert.equal(scheduler.snapshot().acquiring, 2);
  assert.equal(scheduler.snapshot().queued, 1); assert.equal(executed, 0);
  for (const lease of leases) lease.resolve(() => { released++; });
  assert.deepEqual((await Promise.all([first, second, third])).map(item => item.value), ["a", "b", "c"]);
  assert.equal(released, 2); assert.equal(scheduler.snapshot().active, 0); assert.equal(scheduler.snapshot().queuedBytes, 0);
  await scheduler.shutdown();
});

test("scheduler rotates eligible tenants while preserving each tenant FIFO", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1 });
  const gate = deferred<string>(); const started = deferred<void>(); const order: string[] = [];
  const holding = scheduler.run(request("initial", { execute: () => { started.resolve(); return gate.promise; } }));
  await started.promise;
  const calls = [["a", "a1"], ["a", "a2"], ["b", "b1"], ["b", "b2"], ["c", "c1"]].map(([tenant, label]) =>
    scheduler.run(request(tenant, { execute: async () => { order.push(label); return label; } })));
  gate.resolve("initial"); await holding; await Promise.all(calls);
  assert.deepEqual(order, ["a1", "b1", "c1", "a2", "b2"]);
  assert.equal(scheduler.snapshot().queuedTenants, 0); await scheduler.shutdown();
});

test("a different request can grant capacity but cannot run the queued request's I/O callbacks", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1, leaseRetryMs: 20 });
  const requestContext = new AsyncLocalStorage<string>();
  const hold = deferred<string>(); const entered = deferred<void>(); const observed: string[] = []; let attempts = 0;
  const first = requestContext.run("request-a", () => scheduler.run(request("a", { execute: () => { entered.resolve(); return hold.promise; } })));
  await entered.promise;
  const second = requestContext.run("request-b", () => scheduler.run(request("b", {
    tryAcquire: async () => {
      observed.push(`acquire:${requestContext.getStore()}`);
      if (++attempts === 1) return null;
      return () => { observed.push(`release:${requestContext.getStore()}`); };
    },
    execute: async () => { observed.push(`execute:${requestContext.getStore()}`); return "b"; },
  })));
  requestContext.run("request-c", () => hold.resolve("a"));
  await Promise.all([first, second]);
  assert.deepEqual(observed, ["acquire:request-b", "acquire:request-b", "execute:request-b", "release:request-b"]);
  await scheduler.shutdown();
});

test("tenant active and waiting limits cannot be bypassed by extra calls while another tenant runs", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 4 });
  const gate = deferred<string>();
  const running = [scheduler.run(request("same-tenant", { execute: () => gate.promise })), scheduler.run(request("same-tenant", { execute: () => gate.promise }))];
  const queued = [scheduler.run(request("same-tenant")), scheduler.run(request("same-tenant"))];
  await assert.rejects(scheduler.run(request("same-tenant")), errorCode("EXECUTION_BUSY"));
  assert.equal(scheduler.snapshot().active, 2); assert.equal(scheduler.snapshot().queued, 2);
  assert.equal((await scheduler.run(request("independent"))).value, "independent");
  assert.equal(scheduler.snapshot().activeTenants, 1);
  gate.resolve("done"); await Promise.all([...running, ...queued]); await scheduler.shutdown();
});

test("queue count and byte budgets bound retained work independently", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1 });
  const gate = deferred<string>();
  const running = scheduler.run(request("running", { execute: () => gate.promise }));
  const queued = Array.from({ length: 8 }, (_, i) => scheduler.run(request(`tenant-${i}`, { retainedBytes: 256 * 1024 })));
  await assert.rejects(scheduler.run(request("overflow")), errorCode("EXECUTION_BUSY"));
  assert.equal(scheduler.snapshot().queued, 8); assert.equal(scheduler.snapshot().queuedBytes, 2 * 1024 * 1024);
  gate.resolve("done"); await Promise.all([running, ...queued]); await scheduler.shutdown();

  const bytes = new ExecutionScheduler({ capacity: 1, maxQueuedBytes: 10 });
  const busy = deferred<string>();
  const active = bytes.run(request("running", { execute: () => busy.promise }));
  const accepted = bytes.run(request("a", { retainedBytes: 6 }));
  await assert.rejects(bytes.run(request("b", { retainedBytes: 5 })), errorCode("EXECUTION_BUSY"));
  assert.equal(bytes.snapshot().queued, 1); assert.equal(bytes.snapshot().queuedBytes, 6);
  busy.resolve("done"); await Promise.all([active, accepted]); await bytes.shutdown();
});

test("queued deadline and the later execution deadline are independent", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1, maxQueueWaitMs: 300, executionTimeoutMs: 1000 });
  const gate = deferred<string>(); const entered = deferred<void>(); let observed: SchedulerExecutionContext | undefined; let dispatchedAt = 0;
  const active = scheduler.run(request("first", { execute: () => { entered.resolve(); return gate.promise; } }));
  await entered.promise;
  const queued = scheduler.run(request("second", { tryAcquire: async context => { observed = context; dispatchedAt = Date.now(); return () => {}; } }));
  await pause(35); gate.resolve("done");
  const result = await queued; await active;
  assert.ok(result.queueWaitMs >= 25); assert.equal(result.queueWaitMs, observed!.queueWaitMs);
  assert.ok(result.deadlineAt >= dispatchedAt + 990, "queue waiting must not reduce the separately established execution budget");
  await scheduler.shutdown();
});

test("queued expiration and client cancellation never acquire a lease or execute", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1, maxQueueWaitMs: 40 });
  const gate = deferred<string>(); let acquisitions = 0; let executions = 0;
  const active = scheduler.run(request("holding", { execute: () => gate.promise }));
  const stopped = new AbortController();
  const cancelled = assert.rejects(scheduler.run(request("cancelled", { signal: stopped.signal, retainedBytes: 500,
    tryAcquire: async () => { acquisitions++; return () => {}; }, execute: async () => { executions++; return "bad"; } })), errorCode("EXECUTION_CANCELLED"));
  stopped.abort(); await cancelled;
  assert.equal(scheduler.snapshot().queuedBytes, 0);
  const expired = assert.rejects(scheduler.run(request("expired", { tryAcquire: async () => { acquisitions++; return () => {}; }, execute: async () => { executions++; return "bad"; } })), errorCode("QUEUE_TIMEOUT"));
  await expired; assert.equal(acquisitions, 0); assert.equal(executions, 0);
  assert.equal(scheduler.snapshot().queued, 0); assert.equal(scheduler.snapshot().queueExpired, 1);
  await assert.rejects(scheduler.run(request("already-aborted", { signal: stopped.signal })), errorCode("EXECUTION_CANCELLED"));
  gate.resolve("done"); await active; await scheduler.shutdown();
});

test("lease denial retries are backed off and never renew the original queue deadline", async (context) => {
  const initialTime = 1000;
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: initialTime });
  const scheduler = new ExecutionScheduler({ capacity: 1, maxQueueWaitMs: 125, leaseRetryMs: 50 });
  const attempts: number[] = []; let executions = 0;
  const denied = assert.rejects(scheduler.run(request("busy-remote", {
    tryAcquire: async () => { attempts.push(Date.now() - initialTime); return null; },
    execute: async () => { executions++; return "bad"; },
  })), (error: unknown) => error instanceof SchedulerError && error.code === "QUEUE_TIMEOUT"
    && error.executionState === "not_started" && error.queueWaitMs === 125);
  try {
    // A busy real event loop may legitimately skip retries before the deadline.
    // Control time, then drain the request-owned Promise continuation after each tick.
    await nextTurn();
    assert.deepEqual(attempts, [0]);
    assert.equal(scheduler.snapshot().queued, 1); assert.equal(scheduler.snapshot().active, 0);
    context.mock.timers.tick(5);
    assert.equal((await scheduler.run(request("available-tenant"))).value, "available-tenant");
    context.mock.timers.tick(44);
    await nextTurn();
    assert.deepEqual(attempts, [0], "no lease retry before its 50 ms backoff");
    context.mock.timers.tick(1);
    await nextTurn();
    assert.deepEqual(attempts, [0, 50]);
    context.mock.timers.tick(49);
    await nextTurn();
    assert.deepEqual(attempts, [0, 50], "the second denial also observes its backoff");
    context.mock.timers.tick(1);
    await nextTurn();
    assert.deepEqual(attempts, [0, 50, 100]);
    context.mock.timers.tick(24);
    await nextTurn();
    assert.equal(scheduler.snapshot().queued, 1, "the original deadline has not expired at 124 ms");
    context.mock.timers.tick(1);
    await denied;
    assert.equal(Date.now() - initialTime, 125);
    assert.deepEqual(attempts, [0, 50, 100], "the original deadline expires before a fourth retry");
    assert.equal(executions, 0);
    const snapshot = scheduler.snapshot();
    assert.equal(snapshot.active, 0); assert.equal(snapshot.queued, 0); assert.equal(snapshot.queuedBytes, 0);
    assert.equal(snapshot.leaseDenied, 3); assert.equal(snapshot.queueExpired, 1);
  } finally {
    await scheduler.shutdown();
    context.mock.timers.reset();
  }
});

test("a denied lease can later execute exactly once and release exactly once", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1, leaseRetryMs: 20 });
  let acquisitions = 0; let releases = 0; let executions = 0;
  const result = await scheduler.run(request("a", { tryAcquire: async () => ++acquisitions === 1 ? null : () => { releases++; }, execute: async () => { executions++; return "ok"; } }));
  assert.equal(result.value, "ok"); assert.ok(result.queueWaitMs >= 15);
  assert.equal(acquisitions, 2); assert.equal(executions, 1); assert.equal(releases, 1);
  assert.equal(scheduler.snapshot().leaseDenied, 1); await scheduler.shutdown();
});

test("cancelling a lease-denied waiting request reports its accumulated queue wait", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1, leaseRetryMs: 100 });
  const controller = new AbortController(); const attempted = deferred<void>();
  const pending = scheduler.run(request("a", { signal: controller.signal, tryAcquire: async () => { attempted.resolve(); return null; } }));
  const cancelled = assert.rejects(pending, error => error instanceof SchedulerError
    && error.code === "EXECUTION_CANCELLED" && error.executionState === "not_started" && error.queueWaitMs >= 15);
  await attempted.promise; await pause(25); controller.abort(); await cancelled;
  assert.equal(scheduler.snapshot().active, 0); assert.equal(scheduler.snapshot().queuedBytes, 0); await scheduler.shutdown();
});

test("cancelled pending lease acquisition holds capacity and releases a late grant before settling", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1 });
  const grant = deferred<ReleaseExecutionLease | null>(); const releaseGate = deferred<void>(); const releasing = deferred<void>();
  const acquiring = deferred<void>();
  const controller = new AbortController(); let executions = 0; let releases = 0; let settled = false;
  const promise = scheduler.run(request("a", { signal: controller.signal, tryAcquire: () => { acquiring.resolve(); return grant.promise; }, execute: async () => { executions++; return "bad"; } }));
  const cancelled = assert.rejects(promise, errorCode("EXECUTION_CANCELLED")).then(() => { settled = true; });
  await acquiring.promise; controller.abort(); await pause(5);
  assert.equal(scheduler.snapshot().acquiring, 1); assert.equal(settled, false);
  grant.resolve(async () => { releases++; releasing.resolve(); await releaseGate.promise; });
  await releasing.promise;
  assert.equal(scheduler.snapshot().active, 1); assert.equal(scheduler.snapshot().releasing, 1); assert.equal(settled, false);
  releaseGate.resolve(); await cancelled;
  assert.equal(executions, 0); assert.equal(releases, 1); assert.equal(scheduler.snapshot().active, 0);
  await scheduler.shutdown();
});

test("active cancellation reaches execution and retains its slot through cleanup", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1 });
  const controller = new AbortController(); const entered = deferred<void>(); const released = deferred<void>(); const releaseGate = deferred<void>();
  const promise = scheduler.run(request("a", { signal: controller.signal, tryAcquire: async () => async () => { released.resolve(); await releaseGate.promise; },
    execute: context => { entered.resolve(); return new Promise<string>(resolve => context.signal.addEventListener("abort", () => resolve("stopped"), { once: true })); } }));
  const rejected = assert.rejects(promise, errorCode("EXECUTION_CANCELLED", "unknown"));
  await entered.promise; controller.abort(); await released.promise;
  assert.equal(scheduler.snapshot().active, 1); assert.equal(scheduler.snapshot().releasing, 1);
  releaseGate.resolve(); await rejected; await scheduler.shutdown();
});

test("graceful stop rejects waiting/new work without aborting active work; shutdown aborts active", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1 });
  const gate = deferred<string>(); const entered = deferred<void>(); let signal!: AbortSignal;
  const active = scheduler.run(request("a", { execute: context => { signal = context.signal; entered.resolve(); return gate.promise; } }));
  await entered.promise;
  const queued = assert.rejects(scheduler.run(request("b")), errorCode("SERVICE_STOPPING"));
  scheduler.stopAccepting(); await queued;
  await assert.rejects(scheduler.run(request("new")), errorCode("SERVICE_STOPPING"));
  assert.equal(signal.aborted, false); assert.equal(scheduler.snapshot().accepting, false);
  gate.resolve("done"); assert.equal((await active).value, "done"); await scheduler.shutdown();

  const forced = new ExecutionScheduler({ capacity: 1 }); const started = deferred<void>();
  const work = forced.run(request("a", { execute: context => { started.resolve(); return new Promise<string>(resolve => context.signal.addEventListener("abort", () => resolve("stopped"), { once: true })); } }));
  const failure = assert.rejects(work, errorCode("SERVICE_STOPPING", "unknown"));
  await started.promise; await forced.shutdown(); await failure;
  assert.equal(forced.snapshot().active, 0); assert.equal(forced.snapshot().queued, 0);
});

test("throwing execution still releases its lease and execution deadline aborts cooperatively", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1, executionTimeoutMs: 35 }); let releases = 0;
  await assert.rejects(scheduler.run(request("throws", { tryAcquire: async () => () => { releases++; }, execute: async () => { throw new Error("expected"); } })), /expected/);
  await assert.rejects(scheduler.run(request("times-out", { tryAcquire: async () => () => { releases++; }, execute: context => new Promise<string>(resolve => {
    context.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
  }) })), errorCode("EXECUTION_TIMEOUT", "unknown"));
  assert.equal(releases, 2); assert.equal(scheduler.snapshot().active, 0); await scheduler.shutdown();
});

test("lease-denied requeue respects bounds filled during its asynchronous acquisition", async () => {
  const scheduler = new ExecutionScheduler({ capacity: 1, maxQueued: 1 });
  const denied = deferred<ReleaseExecutionLease | null>();
  const first = assert.rejects(scheduler.run(request("a", { tryAcquire: () => denied.promise })), errorCode("EXECUTION_BUSY"));
  const waiting = scheduler.run(request("b"));
  denied.resolve(null); await first;
  assert.equal((await waiting).value, "b"); assert.equal(scheduler.snapshot().queuedBytes, 0); await scheduler.shutdown();
});

test("configuration and payload accounting cannot create unbounded scheduler state", async () => {
  for (const options of [{ capacity: 0 }, { capacity: 9 }, { capacity: 1, maxActivePerTenant: 3 }, { capacity: 1, maxQueued: Infinity }]) {
    assert.throws(() => new ExecutionScheduler(options), /INVALID_EXECUTION_SCHEDULER_CONFIGURATION/);
  }
  const scheduler = new ExecutionScheduler({ capacity: 1, maxQueued: 0 }); const gate = deferred<string>();
  const active = scheduler.run(request("active", { execute: () => gate.promise }));
  await assert.rejects(scheduler.run(request("invalid", { retainedBytes: NaN })), TypeError);
  await Promise.all(Array.from({ length: 50 }, (_, i) => assert.rejects(scheduler.run(request(`unique-${i}`)), errorCode("EXECUTION_BUSY"))));
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.queuedTenants, 0); assert.equal(snapshot.queuedBytes, 0); assert.equal(snapshot.activeTenants, 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /unique-|tenantId/);
  gate.resolve("done"); await active; await scheduler.shutdown();
});
