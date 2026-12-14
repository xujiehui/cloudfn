import assert from "node:assert/strict";
import { test } from "node:test";
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { executeSandbox, validateSandboxCode, SourceValidationCache, SOURCE_VALIDATION_POLICY_VERSION, SOURCE_VALIDATION_CACHE_LIMITS, TENANT_VALIDATION_CACHE_LIMITS } from "../lib/sandbox-core";
import { SandboxPool } from "../deploy/sandbox-pool";
import type { SandboxInput } from "../lib/sandbox-types";

const QuickJS = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
const source = (index = 0) => `export function handler(){globalThis.count=(globalThis.count||0)+1;return {value:${index},count:globalThis.count}}`;
const input = (code = source()): SandboxInput => ({ code, event: {}, invocationId: "tenant-test", functionName: "tenant-test", version: 1 });

test("tenant validation partitions never share hits and retain bounded shares of a single global cache", () => {
  const cache = new SourceValidationCache();
  const check = (code: string, tenant: string) => cache.validate(code, SOURCE_VALIDATION_POLICY_VERSION, tenant);
  assert.equal(check(source(), "tenant-a"), false);
  assert.equal(check(source(), "tenant-b"), false);
  assert.equal(check(source(), "tenant-b"), true);
  for (let index = 1; index <= TENANT_VALIDATION_CACHE_LIMITS.entries; index++) check(source(index), "tenant-a");
  assert.equal(cache.stats().entries, TENANT_VALIDATION_CACHE_LIMITS.entries + 1);
  assert.equal(check(source(), "tenant-b"), true, "one tenant filling its share leaves another tenant's cache alone");
  assert.equal(check(source(), "tenant-a"), false, "that tenant's oldest entry was evicted");
  for (let index = 0; index < 200; index++) check(source(index), "tenant-" + index);
  assert.equal(cache.stats().entries, SOURCE_VALIDATION_CACHE_LIMITS.entries);
  assert.ok(cache.stats().sourceBytes <= SOURCE_VALIDATION_CACHE_LIMITS.sourceBytes);
  assert.throws(() => check(source(), "tenant\0policy"), TypeError);
});

test("tenant byte shares are bounded even for maximum-size UTF-8 sources", () => {
  const cache = new SourceValidationCache();
  for (let tenant = 0; tenant < 8; tenant++) {
    for (let index = 0; index < 10; index++) {
      const base = source(index) + "/*";
      const code = base + "x".repeat(65_536 - Buffer.byteLength(base + "*/")) + "*/";
      cache.validate(code, SOURCE_VALIDATION_POLICY_VERSION, "tenant-" + tenant);
      assert.ok(cache.stats().sourceBytes <= SOURCE_VALIDATION_CACHE_LIMITS.sourceBytes);
    }
    assert.ok(cache.stats().entries <= 32);
  }
  assert.equal(cache.stats().sourceBytes, SOURCE_VALIDATION_CACHE_LIMITS.sourceBytes);
  const single = new SourceValidationCache();
  for (let index = 0; index < 10; index++) {
    const base = source(index) + "/*";
    single.validate(base + "x".repeat(65_536 - Buffer.byteLength(base + "*/")) + "*/", SOURCE_VALIDATION_POLICY_VERSION, "single-tenant");
  }
  assert.equal(single.stats().sourceBytes, TENANT_VALIDATION_CACHE_LIMITS.sourceBytes);
  assert.equal(single.stats().entries, 8);
});

test("an expired host admission cannot parse or start a fresh VM after slow initialization", async () => {
  const wrapped = Object.create(QuickJS) as QuickJSWASMModule;
  let runtimeCount = 0;
  wrapped.newRuntime = options => { runtimeCount++; return QuickJS.newRuntime(options); };
  const deadlineAt = Date.now() - 1;
  const executed = await executeSandbox(wrapped, input(), undefined, { deadlineAt, cachePartition: "tenant-a" });
  const validated = validateSandboxCode(wrapped, source(), { deadlineAt, cachePartition: "tenant-a" });
  assert.equal(executed.error?.code, "EXECUTION_TIMEOUT"); assert.equal(validated.error?.code, "EXECUTION_TIMEOUT");
  assert.equal(runtimeCount, 0);
});

test("the trusted absolute deadline caps host I/O even when the guest requests a later timeout", async () => {
  let complete!: (value: null) => void;
  let calls = 0;
  const pending = new Promise<null>(resolve => { complete = resolve; });
  const started = Date.now();
  const result = await executeSandbox(QuickJS, { ...input('export async function handler(e,c){ await c.storage.get("pending"); return c.storage.set("late",true) }'), wallTimeoutMs: 5000 }, {
    storage: () => { calls++; return pending; },
  }, { deadlineAt: Date.now() + 35, cachePartition: "tenant-a" });
  assert.equal(result.error?.code, "EXECUTION_TIMEOUT"); assert.ok(Date.now() - started < 1000);
  complete(null); await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls, 1, "late completion never enters disposed guest continuations");
});

test("reused Node engines preserve tenant cache partitions and reject stale absolute deadlines", async () => {
  const pool = new SandboxPool(1);
  try {
    await pool.ready();
    const first = await pool.execute(input(), undefined, { cachePartition: "tenant-a", deadlineAt: Date.now() + 3000 });
    const second = await pool.execute(input(), undefined, { cachePartition: "tenant-b", deadlineAt: Date.now() + 3000 });
    const third = await pool.execute(input(), undefined, { cachePartition: "tenant-a", deadlineAt: Date.now() + 3000 });
    assert.equal(first.metrics?.validationCacheHit, false); assert.equal(second.metrics?.validationCacheHit, false); assert.equal(third.metrics?.validationCacheHit, true);
    for (const result of [first, second, third]) assert.deepEqual(result.output, { value: 0, count: 1 });
    const completed = pool.snapshot().tasksCompleted;
    const stale = await pool.execute(input(), undefined, { cachePartition: "tenant-b", deadlineAt: Date.now() - 1 });
    assert.equal(stale.error?.code, "HARD_TIMEOUT"); assert.equal(pool.snapshot().tasksCompleted, completed);
  } finally { await pool.shutdown(); }
});

test("a tenant admission deadline includes worker startup without extending the pool hard timeout", async () => {
  const pool = new SandboxPool(1, 6000, { workerURL: new URL("../deploy/test-fixtures/sandbox-pool-boot-stall.mjs", import.meta.url), startupTimeoutMs: 1000 });
  try {
    const started = Date.now();
    const result = await pool.execute(input(), undefined, { deadlineAt: Date.now() + 35, cachePartition: "tenant-a" });
    assert.equal(result.error?.code, "HARD_TIMEOUT"); assert.ok(Date.now() - started < 1000);
  } finally { await pool.shutdown(); }
});

test("worker environment is a minimal whitelist and never inherits parent service secrets", async () => {
  const previous = process.env.CLOUDFN_SECRET_SENTINEL;
  process.env.CLOUDFN_SECRET_SENTINEL = "test-private-secret";
  const pool = new SandboxPool(1, 6000, { workerURL: new URL("../deploy/test-fixtures/sandbox-env.mjs", import.meta.url) });
  try {
    await pool.ready();
    const result = await pool.execute(input());
    assert.equal(result.success, true);
    assert.deepEqual(Object.keys(result.output as Record<string, unknown>).sort(), ["LANG", "NODE_ENV", "TZ"]);
    assert.doesNotMatch(JSON.stringify(result.output), /test-private-secret|CLOUDFN_SECRET_SENTINEL|PATH|ADMIN_TOKEN|OIDC/);
  } finally {
    await pool.shutdown();
    if (previous === undefined) delete process.env.CLOUDFN_SECRET_SENTINEL; else process.env.CLOUDFN_SECRET_SENTINEL = previous;
  }
});
