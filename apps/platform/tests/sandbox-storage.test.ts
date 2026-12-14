import assert from "node:assert/strict";
import { test } from "node:test";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { executeSandbox, SANDBOX_LIMITS, validateSandboxCode } from "../lib/sandbox-core";
import type { JsonValue, SandboxInput } from "../lib/sandbox-types";
import type { StorageDispatch, StorageRequest } from "../lib/storage-types";
import { SandboxPool } from "../deploy/sandbox-pool";

const QuickJS = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const input = (code: string, extra: Partial<SandboxInput> = {}): SandboxInput => ({
  code, event: {}, invocationId: "storage-test", functionName: "storage", version: 2, ...extra,
});
const run = (code: string, storage?: StorageDispatch, extra: Partial<SandboxInput> = {}) =>
  executeSandbox(QuickJS, input(code, extra), storage ? { storage } : undefined);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("storage supports delayed writes, chained awaits, missing keys and all request options", async () => {
  const requests: StorageRequest[] = [];
  const records = new Map<string, JsonValue>();
  const result = await run(`export async function handler(event, context) {
    const missing = await context.storage.get("missing");
    const created = await context.storage.set("profile", { count: 1 }, { ifRevision: null });
    const found = await context.storage.get("profile");
    const listed = await context.storage.list({ prefix: "pro", cursor: "next-page", limit: 5 });
    const removed = await context.storage.delete("profile", { ifRevision: created.revision });
    return { missing, created, found, listed, removed };
  }`, async request => {
    requests.push(request);
    await delay(8);
    if (request.op === "set") { const item = { key: request.key!, value: request.value!, revision: "rev-1" }; records.set(request.key!, item); return item; }
    if (request.op === "get") return records.get(request.key!) ?? null;
    if (request.op === "list") return { items: [...records.values()], cursor: null };
    return { deleted: records.delete(request.key!) };
  });
  assert.equal(result.success, true, JSON.stringify(result.error));
  const item = { key: "profile", value: { count: 1 }, revision: "rev-1" };
  assert.deepEqual(result.output, { missing: null, created: item, found: item, listed: { items: [item], cursor: null }, removed: { deleted: true } });
  assert.deepEqual(requests[1], { op: "set", key: "profile", value: { count: 1 }, ifRevision: null });
  assert.deepEqual(requests[3], { op: "list", prefix: "pro", cursor: "next-page", limit: 5 });
  assert.deepEqual(requests[4], { op: "delete", key: "profile", ifRevision: "rev-1" });
});

test("Promise.all supports four concurrent operations and preserves result ordering", async () => {
  let inflight = 0;
  let maximum = 0;
  const result = await run(`export async function handler(event, context) {
    return await Promise.all([0, 1, 2, 3].map(n => context.storage.get(String(n))));
  }`, async request => {
    maximum = Math.max(maximum, ++inflight);
    await delay((4 - Number(request.key)) * 5);
    inflight--;
    return request.key!;
  });
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(result.output, ["0", "1", "2", "3"]);
  assert.equal(maximum, 4);
});

test("a fifth inflight request is rejected without dispatching it", async () => {
  const pending = deferred<JsonValue>();
  let submitted = 0;
  const result = await run(`export async function handler(event, context) {
    return await Promise.all([0, 1, 2, 3, 4].map(n => context.storage.get(String(n))));
  }`, () => { submitted++; return pending.promise; });
  assert.equal(result.error?.code, "STORAGE_CONCURRENCY_LIMIT");
  assert.equal(submitted, 4);
  pending.resolve(null);
  await delay(0);
  assert.equal((await run(`export function handler() { return "healthy"; }`)).output, "healthy");
});

test("each invocation permits only twenty storage calls", async () => {
  let submitted = 0;
  const result = await run(`export async function handler(event, context) {
    for (let i = 0; i < 21; i++) await context.storage.get(String(i));
    return true;
  }`, async () => { submitted++; return null; });
  assert.equal(result.error?.code, "STORAGE_OPERATION_LIMIT");
  assert.equal(submitted, SANDBOX_LIMITS.storageCalls);
  assert.equal((await run(`export async function handler(event, context) { return await context.storage.get("new"); }`, async () => true)).output, true);
});

test("storage is explicitly unavailable without a capability and ordinary functions still work", async () => {
  assert.equal((await run(`export function handler() { return 42; }`)).output, 42);
  const result = await run(`export async function handler(event, context) { return await context.storage.get("x"); }`);
  assert.equal(result.error?.code, "STORAGE_UNAVAILABLE");
  const caught = await run(`export async function handler(event, context) {
    try { await context.storage.get("x"); } catch (error) { return { name: error.name, code: error.code }; }
  }`);
  assert.deepEqual(caught.output, { name: "Error", code: "STORAGE_UNAVAILABLE" });
});

test("storage errors preserve allowed codes with safe guest Error messages", async () => {
  for (const asynchronous of [false, true]) {
    const storage: StorageDispatch = () => {
      const error = Object.assign(new Error("SECRET_SQL /srv/private/database.sqlite password=secret"), { code: "STORAGE_CONFLICT" });
      if (asynchronous) return Promise.reject(error);
      throw error;
    };
    const uncaught = await run(`export async function handler(event, context) { return await context.storage.get("x"); }`, storage);
    assert.equal(uncaught.error?.code, "STORAGE_CONFLICT");
    assert.doesNotMatch(uncaught.error?.message ?? "", /SECRET|private|password|sandbox|node_modules/);
    const caught = await run(`export async function handler(event, context) {
      try { await context.storage.get("x"); } catch (error) { return { name: error.name, code: error.code, message: error.message }; }
    }`, storage);
    assert.equal(caught.success, true);
    assert.equal((caught.output as { name: string }).name, "Error");
    assert.equal((caught.output as { code: string }).code, "STORAGE_CONFLICT");
    assert.doesNotMatch((caught.output as { message: string }).message, /SECRET|private|password/);
  }
  const unknown = await run(`export async function handler(event, context) { return await context.storage.get("x"); }`, async () => { throw new Error("SECRET_HOST_ERROR"); });
  assert.equal(unknown.error?.code, "STORAGE_UNAVAILABLE");
  assert.doesNotMatch(unknown.error?.message ?? "", /SECRET/);
  const forged = await run(`export function handler() { const error = new Error("guest"); error.code = "STORAGE_UNKNOWN_INTERNAL"; throw error; }`);
  assert.equal(forged.error?.code, "EXECUTION_ERROR");
});

test("environment is informational and capabilities remain isolated across simultaneous invocations", async () => {
  const code = `export async function handler(event, context) {
    try { context.environment = "production"; } catch (_) {}
    return { environment: context.environment, value: await context.storage.get("same-key", { environment: "other" }) };
  }`;
  const requests: StorageRequest[] = [];
  const [first, second] = await Promise.all([
    run(code, async request => { requests.push(request); await delay(12); return "scope-A"; }),
    run(code, async request => { requests.push(request); await delay(2); return "scope-B"; }, { environment: "production" }),
  ]);
  assert.deepEqual(first.output, { environment: "test", value: "scope-A" });
  assert.deepEqual(second.output, { environment: "production", value: "scope-B" });
  assert.deepEqual(requests, [{ op: "get", key: "same-key" }, { op: "get", key: "same-key" }]);
});

test("storage accessors are rejected and Proxy traps stay inside the interruptible guest", async () => {
  let submitted = 0;
  const storage: StorageDispatch = async () => { submitted++; return null; };
  const result = await run(`export async function handler(event, context) {
    return await context.storage.set("x", { get unsafe() { while (true) {} } });
  }`, storage, { timeoutMs: 50 });
  assert.equal(result.error?.code, "STORAGE_INVALID_VALUE");
  assert.equal(submitted, 0);
  const proxy = await run(`export async function handler(event, context) {
    return await context.storage.set("x", new Proxy({}, { ownKeys() { while (true) {} } }));
  }`, storage, { timeoutMs: 50 });
  assert.equal(proxy.error?.code, "EXECUTION_LIMIT");
  for (const expression of ["1n", "(() => { const x = {}; x.x = x; return x; })()", "undefined"]) {
    const invalid = await run(`export async function handler(event, context) { return await context.storage.set("x", ${expression}); }`, storage);
    assert.equal(invalid.error?.code, "STORAGE_INVALID_VALUE", expression);
  }
  assert.equal(submitted, 0);
});

test("storage rejects values that JSON.stringify would silently change or omit", async () => {
  let submitted = 0;
  const expressions = [
    "NaN", "Infinity", "-Infinity", "{ nested: undefined }", "[undefined]", "{ callback() {} }",
    "[Symbol('x')]", "{ [Symbol('key')]: 1 }", "{ toJSON() { return 'changed'; } }",
    "new Date()", "new Map()", "new Uint8Array([1, 2])", "Object.create({ inherited: true })",
    "new Array(2)", "[1, , 3]", "Object.defineProperty({}, 'hidden', { value: 1 })",
    "(() => { let x = 1; for (let i = 0; i < 65; i++) x = { x }; return x; })()",
  ];
  for (const expression of expressions) {
    const result = await run(`export async function handler(event, context) { return await context.storage.set("x", ${expression}); }`, async () => { submitted++; return null; });
    assert.equal(result.error?.code, "STORAGE_INVALID_VALUE", expression);
  }
  assert.equal(submitted, 0);
});

test("strict JSON storage accepts repeated references and the documented nesting boundary", async () => {
  const captured: StorageRequest[] = [];
  const result = await run(`export async function handler(event, context) {
    const shared = { number: 42, text: "ok", bool: true, empty: null };
    await context.storage.set("shared", [shared, shared, Object.create(null)]);
    let value = 1;
    for (let i = 0; i < 64; i++) value = { value };
    await context.storage.set("depth", value);
    return true;
  }`, async request => { captured.push(request); return null; });
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(captured[0].value, [{ number: 42, text: "ok", bool: true, empty: null }, { number: 42, text: "ok", bool: true, empty: null }, {}]);
  assert.equal(captured.length, 2);
});

test("storage copies JSON values without invoking inherited toJSON hooks", async () => {
  const captured: StorageRequest[] = [];
  const result = await run(`export async function handler(event, context) {
    Object.prototype.toJSON = () => { throw new Error("must not run"); };
    Array.prototype.toJSON = () => { throw new Error("must not run"); };
    await context.storage.set("safe", { list: [1, 2], nested: { safe: true } });
    delete Object.prototype.toJSON;
    delete Array.prototype.toJSON;
    return true;
  }`, async request => { captured.push(request); return null; });
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(captured, [{ op: "set", key: "safe", value: { list: [1, 2], nested: { safe: true } } }]);
});

test("request and response byte bounds include UTF-8 content", async () => {
  let submitted = 0;
  const request = await run(`export async function handler(event, context) { return await context.storage.set("x", "界".repeat(23000)); }`, async () => { submitted++; return null; });
  assert.equal(request.error?.code, "STORAGE_REQUEST_TOO_LARGE");
  assert.equal(submitted, 0);
  const response = await run(`export async function handler(event, context) { return await context.storage.get("x"); }`, async () => "界".repeat(23000));
  assert.equal(response.error?.code, "STORAGE_RESPONSE_TOO_LARGE");
  const invalid = await run(`export async function handler(event, context) { return await context.storage.get("x"); }`, async () => undefined as unknown as JsonValue);
  assert.equal(invalid.error?.code, "STORAGE_INVALID_RESPONSE");
});

test("captured JSON intrinsics protect storage arguments and results from global mutation", async () => {
  const requests: StorageRequest[] = [];
  const result = await run(`export async function handler(event, context) {
    JSON.stringify = () => "tampered";
    JSON.parse = () => "tampered";
    return await context.storage.set("key", { safe: true }, { ifRevision: null });
  }`, async request => { requests.push(request); return { safe: true }; });
  assert.deepEqual(result.output, { safe: true });
  assert.deepEqual(requests, [{ op: "set", key: "key", value: { safe: true }, ifRevision: null }]);
});

test("storage I/O uses the overall deadline without consuming the CPU time budget", async () => {
  const result = await run(`export async function handler(event, context) {
    return await context.storage.get("slow");
  }`, async () => { await delay(100); return true; }, { timeoutMs: 50, wallTimeoutMs: 500 });
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.equal(result.output, true);
  assert.ok(result.durationMs >= 90);
});

test("pending storage is bounded by the wall deadline and late success cannot touch a disposed VM", async () => {
  const pending = deferred<JsonValue>();
  const before = performance.now();
  const result = await run(`export async function handler(event, context) { return await context.storage.get("never"); }`, () => pending.promise, { wallTimeoutMs: 35 });
  assert.equal(result.error?.code, "EXECUTION_TIMEOUT");
  assert.ok(performance.now() - before < 1000);
  pending.resolve({ late: true });
  await delay(0);
  assert.equal((await run(`export function handler() { return "healthy-after-timeout"; }`)).output, "healthy-after-timeout");
});

test("the host deadline timer works even when Date.now is frozen", async () => {
  const originalNow = Date.now;
  try {
    Date.now = () => 12345;
    const result = await run(`export async function handler(event, context) { return await context.storage.get("never"); }`, () => new Promise(() => {}), { wallTimeoutMs: 30 });
    assert.equal(result.error?.code, "EXECUTION_TIMEOUT");
  } finally { Date.now = originalNow; }
});

test("unawaited storage does not extend invocation life or execute deferred guest writes", async () => {
  const pending = deferred<JsonValue>();
  const requests: StorageRequest[] = [];
  const result = await run(`export function handler(event, context) {
    context.storage.get("first").then(() => context.storage.set("late", true));
    return "done";
  }`, request => { requests.push(request); return pending.promise; });
  assert.equal(result.output, "done");
  assert.deepEqual(requests, [{ op: "get", key: "first" }]);
  pending.resolve(null);
  await delay(10);
  assert.deepEqual(requests, [{ op: "get", key: "first" }]);
  assert.equal((await run(`export function handler() { return true; }`)).output, true);
});

test("already submitted writes are immediate and cannot be rolled back on return", async () => {
  const pending = deferred<JsonValue>();
  const committed: StorageRequest[] = [];
  const result = await run(`export function handler(event, context) {
    context.storage.set("written", true);
    return "done";
  }`, request => { committed.push(request); return pending.promise; });
  assert.equal(result.output, "done");
  assert.deepEqual(committed, [{ op: "set", key: "written", value: true }]);
  pending.reject(Object.assign(new Error("late secret failure"), { code: "STORAGE_UNAVAILABLE" }));
  await delay(5);
  assert.equal((await run(`export function handler() { return "healthy-after-rejection"; }`)).output, "healthy-after-rejection");
});

test("async storage does not replenish infinite loop or microtask budgets", async () => {
  for (const body of [
    `while (true) {}`,
    `function forever() { return Promise.resolve().then(forever); } return await forever();`,
  ]) {
    const result = await run(`export async function handler(event, context) { await context.storage.get("x"); ${body} }`, async () => { await delay(5); return null; }, { timeoutMs: 50 });
    assert.equal(result.error?.code, "EXECUTION_LIMIT");
  }
});

test("publish validation never runs top-level statements or needs a storage capability", () => {
  const validated = validateSandboxCode(QuickJS, `while (true) {} export async function handler(event, context) { return await context.storage.get("x"); }`);
  assert.equal(validated.valid, true);
});

test("worker RPC handles repeated, chained and concurrent storage messages without cloning capabilities", async () => {
  const pool = new SandboxPool(1);
  const records = new Map<string, JsonValue>();
  const requests: StorageRequest[] = [];
  try {
    const result = await pool.execute(input(`export async function handler(event, context) {
      await context.storage.set("one", 1, { ifRevision: null });
      await context.storage.set("two", 2);
      const values = await Promise.all([context.storage.get("one"), context.storage.get("two")]);
      return { values, environment: context.environment };
    }`, { environment: "production" }), {
      storage: async request => {
        requests.push(request);
        await delay(5);
        if (request.op === "set") { records.set(request.key!, request.value!); return { revision: "r" }; }
        return records.get(request.key!) ?? null;
      },
    });
    assert.equal(result.success, true, JSON.stringify(result.error));
    assert.deepEqual(result.output, { values: [1, 2], environment: "production" });
    assert.equal(requests.length, 4);
    assert.equal(requests[0].ifRevision, null);
  } finally { await pool.shutdown(); }
});

test("worker RPC preserves safe storage errors and explicit unavailable capability errors", async () => {
  const pool = new SandboxPool(1);
  try {
    const code = input(`export async function handler(event, context) { return await context.storage.get("x"); }`);
    const failed = await pool.execute(code, { storage: async () => { throw Object.assign(new Error("SECRET /host/db"), { code: "STORAGE_CONFLICT" }); } });
    assert.equal(failed.error?.code, "STORAGE_CONFLICT");
    assert.doesNotMatch(failed.error?.message ?? "", /SECRET|host|node_modules/);
    const missing = await pool.execute(code);
    assert.equal(missing.error?.code, "STORAGE_UNAVAILABLE");
  } finally { await pool.shutdown(); }
});

test("worker completion closes RPC and drops late responses without submitting detached writes", async () => {
  const pool = new SandboxPool(1);
  const pending = deferred<JsonValue>();
  const requests: StorageRequest[] = [];
  try {
    const result = await pool.execute(input(`export function handler(event, context) {
      context.storage.get("first").then(() => context.storage.set("late", true));
      return "finished";
    }`), { storage: request => { requests.push(request); return pending.promise; } });
    assert.equal(result.output, "finished");
    assert.deepEqual(requests, [{ op: "get", key: "first" }]);
    pending.resolve(null);
    await delay(10);
    assert.equal(requests.length, 1);
    const healthy = await pool.execute(input(`export function handler() { return "healthy"; }`));
    assert.equal(healthy.output, "healthy");
  } finally { await pool.shutdown(); }
});

test("worker hard deadline remains independent of stalled storage and late replies", async () => {
  const pool = new SandboxPool(1, 600);
  const pending = deferred<JsonValue>();
  let submitted = 0;
  try {
    const result = await pool.execute(input(`export async function handler(event, context) { return await context.storage.get("never"); }`), {
      storage: () => { submitted++; return pending.promise; },
    });
    assert.equal(submitted, 1);
    assert.equal(result.error?.code, "HARD_TIMEOUT");
    pending.resolve("too late");
    await delay(5);
  } finally { await pool.shutdown(); }
});
