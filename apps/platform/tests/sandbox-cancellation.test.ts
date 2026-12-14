import assert from "node:assert/strict";
import { test } from "node:test";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { executeSandbox, validateSandboxCode } from "../lib/sandbox-core";
import type { JsonValue, SandboxInput } from "../lib/sandbox-types";

const engine = newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
const input = (code: string): SandboxInput => ({ code, event: {}, invocationId: "cancel-test", functionName: "cancel", version: 1 });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }

test("pre-cancelled execution and validation never initialize a guest runtime", async () => {
  const QuickJS = await engine; let runtimes = 0;
  const wrapped = Object.create(QuickJS) as typeof QuickJS;
  wrapped.newRuntime = (...args) => { runtimes++; return QuickJS.newRuntime(...args); };
  const controller = new AbortController(); controller.abort();
  const source = 'export function handler() { return "bad"; }';
  const result = await executeSandbox(wrapped, input(source), undefined, { signal: controller.signal });
  const validation = validateSandboxCode(wrapped, source, { signal: controller.signal });
  assert.equal(result.error?.code, "EXECUTION_CANCELLED"); assert.equal(result.executionState, "not_started");
  assert.equal(validation.error?.code, "EXECUTION_CANCELLED"); assert.equal(runtimes, 0);
});

test("cancelling a VM waiting for host I/O wakes disposal and prevents a later detached mutation", async () => {
  const QuickJS = await engine; const controller = new AbortController(); const entered = deferred<void>(); const pending = deferred<JsonValue>();
  let writes = 0; let closed = 0;
  const executing = executeSandbox(QuickJS, input('export async function handler(e,c) { await c.storage.get("x"); await c.storage.set("late",true); return true; }'), {
    storage: request => { if (request.op === "set") writes++; entered.resolve(); return pending.promise; },
  }, { signal: controller.signal, closeCapabilities: () => { closed++; } });
  await entered.promise; controller.abort(); const result = await executing;
  assert.equal(result.error?.code, "EXECUTION_CANCELLED"); assert.equal(result.executionState, "unknown"); assert.equal(closed, 1);
  pending.resolve("old-value"); await Promise.resolve();
  const healthy = await executeSandbox(QuickJS, input('export function handler() { return "ok"; }'));
  assert.equal(healthy.output, "ok"); assert.equal(healthy.executionState, "completed"); assert.equal(writes, 0);
});

test("trusted execution state follows guest entry instead of guest-controlled error text", async () => {
  const QuickJS = await engine;
  const rejected = await executeSandbox(QuickJS, input('import x from "disabled"; export function handler() { return x; }'));
  assert.equal(rejected.executionState, "not_started");
  const guestError = await executeSandbox(QuickJS, input('export function handler() { throw Object.assign(new Error("EXECUTION_BUSY"), {code:"EXECUTION_BUSY", executionState:"not_started"}); }'));
  assert.equal(guestError.success, false); assert.equal(guestError.executionState, "unknown");
  const moduleError = await executeSandbox(QuickJS, input('throw new Error("module"); export function handler() { return 1; }'));
  assert.equal(moduleError.executionState, "unknown");
});
