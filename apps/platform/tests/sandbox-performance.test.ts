import assert from "node:assert/strict";
import { test } from "node:test";
import { version as acornVersion } from "acorn";
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSWASMModule } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import {
  executeSandbox, getSourceValidationCacheStats, resetSourceValidationCache, SANDBOX_LIMITS,
  SOURCE_VALIDATION_CACHE_LIMITS, SOURCE_VALIDATION_POLICY_VERSION, SourceValidationCache, validateSandboxCode,
} from "../lib/sandbox-core";
import type { ExecutionMetrics, SandboxInput } from "../lib/sandbox-types";

const QuickJS = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
const input = (code: string, event: unknown = null): SandboxInput => ({
  code, event, invocationId: "metrics-invocation", functionName: "metrics-function", version: 1,
});

function finiteMetrics(metrics: ExecutionMetrics | undefined): asserts metrics is ExecutionMetrics {
  assert.ok(metrics);
  assert.ok(["monotonic", "io-coarse"].includes(metrics.clock));
  for (const [name, value] of Object.entries(metrics)) {
    if (name.endsWith("Ms")) assert.ok(typeof value === "number" && Number.isFinite(value) && value >= 0, `${name}: ${value}`);
  }
}

test("static approval is bound to exact source and the parser/security policy namespace", () => {
  const cache = new SourceValidationCache();
  const source = "export function handler(){return 'cache-exact-source'}";
  assert.equal(cache.validate(source), false);
  assert.equal(cache.validate(source), true);
  assert.equal(cache.validate(source + "\n"), false);
  assert.equal(cache.validate(source, "next-policy/acorn-next"), false);
  assert.equal(cache.validate(source, "next-policy/acorn-next"), true);
  assert.equal(cache.validate(source), true);
  assert.match(SOURCE_VALIDATION_POLICY_VERSION, /cloudfn-static-source-v1/);
  assert.ok(SOURCE_VALIDATION_POLICY_VERSION.includes(`acorn-${acornVersion}`));
  assert.equal(cache.stats().entries, 3);

  for (const rejected of [
    source + '; import "private-module"',
    source + '; if(false){import("private-module")}',
    "export const handler = 42",
    "export function handler( {",
  ]) {
    for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => cache.validate(rejected));
  }
  assert.equal(cache.stats().entries, 3, "failed checks must never enter the success cache");
  assert.throws(() => cache.validate(source + " ".repeat(SANDBOX_LIMITS.sourceBytes)), { code: "SOURCE_TOO_LARGE" });
});

test("static approval LRU refreshes hits and enforces its entry limit", () => {
  const cache = new SourceValidationCache();
  const source = (index: number) => `export function handler(){return ${index}}`;
  for (let i = 0; i < SOURCE_VALIDATION_CACHE_LIMITS.entries; i++) assert.equal(cache.validate(source(i)), false);
  assert.equal(cache.stats().entries, 128);
  assert.equal(cache.validate(source(0)), true);
  assert.equal(cache.validate(source(128)), false);
  assert.equal(cache.validate(source(0)), true, "recently used entry must survive eviction");
  assert.equal(cache.validate(source(1)), false, "oldest unused entry must be evicted");
  assert.equal(cache.stats().entries, 128);
  assert.equal(cache.stats().evictions, 2);
});

test("static approval enforces UTF-8 byte capacity and exposes source-free resettable counters", () => {
  const cache = new SourceValidationCache();
  const source = (index: number) => {
    const prefix = `export function handler(){return ${index}}/*`;
    const padding = SANDBOX_LIMITS.sourceBytes - Buffer.byteLength(prefix + "*/");
    return prefix + "😀".repeat(Math.floor(padding / 4)) + "x".repeat(padding % 4) + "*/";
  };
  for (let i = 0; i < 33; i++) {
    assert.equal(Buffer.byteLength(source(i)), 64 * 1024);
    assert.equal(cache.validate(source(i)), false);
  }
  assert.equal(cache.stats().entries, 32);
  assert.equal(cache.stats().sourceBytes, 2 * 1024 * 1024);
  assert.equal(cache.stats().evictions, 1);
  assert.equal(cache.validate(source(0)), false);
  const stats = cache.stats();
  assert.ok(Object.isFrozen(stats));
  assert.deepEqual(Object.keys(stats).sort(), ["entries", "evictions", "hits", "misses", "sourceBytes"]);
  assert.ok(!JSON.stringify(stats).includes("handler"));
  cache.reset();
  assert.deepEqual(cache.stats(), { entries: 0, sourceBytes: 0, hits: 0, misses: 0, evictions: 0 });
});

test("cached source still creates fresh globals and binds each invocation capability", async () => {
  resetSourceValidationCache();
  const source = `
    globalThis.calls = (globalThis.calls || 0) + 1;
    export async function handler(event, context) {
      return { calls: globalThis.calls, owner: await context.storage.get("owner"), id: context.invocationId, value: event.value };
    }
  `;
  for (const [index, owner] of ["alice", "bob"].entries()) {
    const result = await executeSandbox(QuickJS, { ...input(source, { value: index }), invocationId: owner }, {
      storage: async request => { assert.equal(request.op, "get"); return owner; },
    });
    assert.equal(result.success, true, JSON.stringify(result.error));
    assert.deepEqual(result.output, { calls: 1, owner, id: owner, value: index });
    assert.equal(result.metrics?.validationCacheHit, index > 0);
  }
  const oversized = await executeSandbox(QuickJS, input(source, "x".repeat(SANDBOX_LIMITS.inputBytes)));
  assert.equal(oversized.metrics?.validationCacheHit, true);
  assert.equal(oversized.error?.code, "INPUT_TOO_LARGE");
  const stats = getSourceValidationCacheStats();
  assert.equal(stats.policyVersion, SOURCE_VALIDATION_POLICY_VERSION);
  assert.equal(stats.parserVersion, acornVersion);
  assert.ok(!JSON.stringify(stats).includes("globalThis"));
  resetSourceValidationCache();
  assert.equal(getSourceValidationCacheStats().entries, 0);
});

test("a static cache hit does not skip the trusted-sentinel compiler validation", () => {
  resetSourceValidationCache();
  const source = "while(true){};export function handler(){return 'validation-cache'}";
  const first = validateSandboxCode(QuickJS, source);
  assert.equal(first.valid, true);
  assert.equal(first.metrics?.validationCacheHit, false);
  const wrapped = Object.create(QuickJS) as QuickJSWASMModule;
  wrapped.newRuntime = options => {
    const runtime = QuickJS.newRuntime(options);
    const newContext = runtime.newContext.bind(runtime);
    runtime.newContext = options => {
      const vm = newContext(options);
      const evaluate = vm.evalCode.bind(vm);
      vm.evalCode = () => evaluate("42", "missing-sentinel.js", { type: "global" });
      return vm;
    };
    return runtime;
  };
  const second = validateSandboxCode(wrapped, source);
  assert.equal(second.metrics?.validationCacheHit, true);
  assert.equal(second.valid, false);
  assert.equal(second.error?.code, "RUNTIME_ERROR");
});

test("performance phases include cleanup while legacy duration stops before cleanup", async t => {
  let wall = 1000;
  let performanceTime = 0;
  const advance = (ms: number) => { wall += ms; performanceTime += ms; };
  t.mock.method(Date, "now", () => wall);
  const wrapped = Object.create(QuickJS) as QuickJSWASMModule;
  wrapped.newRuntime = options => {
    advance(10);
    const runtime = QuickJS.newRuntime(options);
    const newContext = runtime.newContext.bind(runtime);
    const disposeRuntime = runtime.dispose.bind(runtime);
    runtime.dispose = () => { advance(7); disposeRuntime(); };
    runtime.newContext = options => {
      advance(20);
      const vm = newContext(options);
      const evaluate = vm.evalCode.bind(vm);
      const call = vm.callFunction.bind(vm);
      const disposeContext = vm.dispose.bind(vm);
      let calls = 0;
      vm.evalCode = (source, filename, options) => {
        advance(filename === "cloudfn-bootstrap.js" ? 30 : 40);
        return evaluate(source, filename, options);
      };
      vm.callFunction = ((...args: Parameters<QuickJSContext["callFunction"]>) => {
        advance(++calls === 1 ? 15 : 50);
        return call(...args);
      }) as QuickJSContext["callFunction"];
      vm.dispose = () => { advance(5); disposeContext(); };
      return vm;
    };
    return runtime;
  };
  const result = await executeSandbox(wrapped, input("export function handler(){return 'phase-metrics'}"), undefined, { now: () => performanceTime });
  assert.equal(result.success, true, JSON.stringify(result.error));
  finiteMetrics(result.metrics);
  assert.equal(result.metrics.clock, "monotonic");
  assert.equal(result.metrics.staticValidationMs, 0);
  assert.equal(result.metrics.sandboxInitMs, 75);
  assert.equal(result.metrics.moduleEvalMs, 40);
  assert.equal(result.metrics.handlerMs, 50);
  assert.equal(result.metrics.cleanupMs, 12);
  assert.equal(result.metrics.vmTotalMs, 177);
  assert.equal(result.durationMs, 165);
  assert.equal(wall, 1177);
});

test("metric clocks and guest output cannot alter budget clocks or host metrics", async () => {
  const event = { metrics: { clock: "io-coarse", vmTotalMs: -100, validationCacheHit: true } };
  const source = "export function handler(event){return event}";
  for (const read of [() => NaN, () => Infinity, () => -Infinity, () => { throw new Error("clock unavailable"); }]) {
    const result = await executeSandbox(QuickJS, input(source, event), undefined, { now: read });
    assert.equal(result.success, true);
    assert.deepEqual(result.output, event);
    finiteMetrics(result.metrics);
    assert.equal(result.metrics.clock, "monotonic");
    assert.equal(result.metrics.vmTotalMs, 0);
  }
  const limited = await executeSandbox(QuickJS, { ...input("export function handler(){while(true){}}"), timeoutMs: 25 }, undefined, { clock: "io-coarse", now: () => 0 });
  assert.equal(limited.error?.code, "EXECUTION_LIMIT");
  assert.equal(limited.metrics?.clock, "io-coarse");
  finiteMetrics(limited.metrics);
});

test("validation and early failures include finite host metrics without fabricated later phases", async () => {
  const valid = validateSandboxCode(QuickJS, "export function handler(){return 'validation-metrics'}", { clock: "io-coarse" });
  assert.equal(valid.valid, true);
  finiteMetrics(valid.metrics);
  assert.equal(valid.metrics.clock, "io-coarse");
  assert.equal(valid.metrics.handlerMs, undefined);
  assert.equal(typeof valid.metrics.moduleEvalMs, "number");
  assert.equal(typeof valid.metrics.cleanupMs, "number");
  for (const result of [
    validateSandboxCode(QuickJS, "export function handler( {"),
    await executeSandbox(QuickJS, input("export const handler=42")),
  ]) {
    finiteMetrics(result.metrics);
    assert.equal(result.metrics.validationCacheHit, false);
    assert.equal(typeof result.metrics.staticValidationMs, "number");
    assert.equal(result.metrics.sandboxInitMs, undefined);
    assert.equal(result.metrics.cleanupMs, 0);
    assert.equal(typeof result.metrics.vmTotalMs, "number");
  }
});

test("instrumentation preserves cleanup failure propagation so adapters can discard the engine", async () => {
  const wrapped = Object.create(QuickJS) as QuickJSWASMModule;
  wrapped.newRuntime = options => {
    const runtime = QuickJS.newRuntime(options);
    const dispose = runtime.dispose.bind(runtime);
    runtime.dispose = () => { dispose(); throw new Error("simulated cleanup failure"); };
    return runtime;
  };
  const source = "export function handler(){return 'cleanup-failure'}";
  await assert.rejects(executeSandbox(wrapped, input(source)), /simulated cleanup failure/);
  assert.throws(() => validateSandboxCode(wrapped, source), /simulated cleanup failure/);
});
