import assert from "node:assert/strict";
import { test } from "node:test";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { executeSandbox, SANDBOX_LIMITS, validateSandboxCode } from "../lib/sandbox-core";

const QuickJS = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);

function run(code: string, event: unknown = { name: "Alice" }, timeoutMs = 1000) {
  return executeSandbox(QuickJS, {
    code, event, invocationId: "inv-test", functionName: "hello", version: 3, timeoutMs,
  });
}

test("executes a named ES-module handler and captures structured logs", async () => {
  const result = await run(`
    export function handler(event, context) {
      context.log.info("hello", { name: event.name });
      console.warn("a warning");
      return { greeting: "Hello " + event.name, id: context.invocationId, version: context.version };
    }
  `);
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(result.output, { greeting: "Hello Alice", id: "inv-test", version: 3 });
  assert.equal(result.logs.length, 2);
  assert.equal(result.logs[0].level, "info");
  assert.match(result.logs[0].message, /Alice/);
  assert.equal(result.logs[1].level, "warn");
});

test("resolves immediate async work and top-level await", async () => {
  const result = await run(`
    const factor = await Promise.resolve(2);
    export async function handler(event) {
      const answer = await Promise.resolve(event.value * factor);
      return { answer };
    }
  `, { value: 21 });
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(result.output, { answer: 42 });
});

test("supports aliases exported as handler", async () => {
  const result = await run(`function add(event) { return event.a + event.b; } export { add as handler };`, { a: 2, b: 3 });
  assert.equal(result.success, true);
  assert.equal(result.output, 5);
});

test("reports synchronous and asynchronous exceptions without leaking host stacks", async () => {
  for (const code of [
    `export function handler() { throw new Error("business failure"); }`,
    `export async function handler() { await Promise.resolve(); throw new Error("business failure"); }`,
  ]) {
    const result = await run(code);
    assert.equal(result.success, false);
    assert.equal(result.error?.code, "EXECUTION_ERROR");
    assert.match(result.error?.message ?? "", /business failure/);
    assert.doesNotMatch(result.error?.message ?? "", /sandbox-core|node_modules/);
  }
});

test("syntax validation compiles without executing top-level code", () => {
  assert.equal(validateSandboxCode(QuickJS, `throw new Error("must not run"); export function handler() { return 1; }`).valid, true);
  const invalid = validateSandboxCode(QuickJS, `export function handler( {`);
  assert.equal(invalid.valid, false);
  assert.equal(invalid.error?.code, "SYNTAX_ERROR");
});

test("publish validation requires a direct callable handler without running it", () => {
  for (const code of [
    `export const handler = (event) => event;`,
    `const handler = async function(event) { return event; }; export { handler };`,
    `function process(event) { return event; } export { process as handler };`,
    `export async function handler() { throw new Error("not during publish"); }`,
  ]) assert.equal(validateSandboxCode(QuickJS, code).valid, true, code);
  for (const code of [
    `export const other = 1;`,
    `export const handler = 42;`,
    `export default function handler() { return 1; }`,
    `export function* handler() { yield 1; }`,
  ]) {
    const validation = validateSandboxCode(QuickJS, code);
    assert.equal(validation.valid, false, code);
    assert.equal(validation.error?.code, "HANDLER_MISSING", code);
  }
});

test("publish validation rejects static, dynamic and re-exported imports", () => {
  for (const code of [
    `import value from "npm-package"; export function handler() { return value; }`,
    `export async function handler() { return import("npm-package"); }`,
    `export { handler } from "npm-package";`,
  ]) assert.equal(validateSandboxCode(QuickJS, code).error?.code, "IMPORTS_DISABLED");
  assert.equal(validateSandboxCode(QuickJS, `// import is allowed in a comment\nexport function handler() { return "import('string')"; }`).valid, true);
});

test("rejects imports and missing handler exports", async () => {
  const imported = await run(`import fs from "node:fs"; export function handler() { return fs; }`);
  assert.equal(imported.success, false);
  assert.equal(imported.error?.code, "IMPORTS_DISABLED");
  const missing = await run(`export const other = 1;`);
  assert.equal(missing.success, false);
  assert.equal(missing.error?.code, "HANDLER_MISSING");
});

test("does not expose process, require, fetch, timers, or WebAssembly", async () => {
  const result = await run(`export function handler() {
    return {
      process: typeof process, require: typeof require, fetch: typeof fetch,
      timer: typeof setTimeout, wasm: typeof WebAssembly,
      viaConstructor: Function("return typeof process")()
    };
  }`);
  assert.equal(result.success, true);
  assert.deepEqual(result.output, {
    process: "undefined", require: "undefined", fetch: "undefined", timer: "undefined",
    wasm: "undefined", viaConstructor: "undefined",
  });
});

test("terminates an infinite loop even after guest Date is replaced", async () => {
  const before = performance.now();
  const result = await run(`export function handler() { globalThis.Date = {now: () => 0}; while (true) {} }`, {}, 50);
  assert.equal(result.success, false);
  assert.equal(result.error?.code, "EXECUTION_LIMIT");
  assert.ok(performance.now() - before < 3000);
});

test("instruction budget works when the host wall clock is frozen", async () => {
  const originalNow = Date.now;
  try {
    Date.now = () => 12345;
    const result = await run(`export function handler() { while (true) {} }`, {}, 50);
    assert.equal(result.success, false);
    assert.equal(result.error?.code, "EXECUTION_LIMIT");
  } finally { Date.now = originalNow; }
});

test("bounds an endlessly replenished microtask queue", async () => {
  const result = await run(`
    export async function handler() {
      function forever() { return Promise.resolve().then(forever); }
      return await forever();
    }
  `, {}, 100);
  assert.equal(result.success, false);
  assert.equal(result.error?.code, "EXECUTION_LIMIT");
});

test("unresolvable promises fail instead of hanging the HTTP request", async () => {
  const result = await run(`export async function handler() { await new Promise(() => {}); return 1; }`);
  assert.equal(result.success, false);
  assert.equal(result.error?.code, "UNRESOLVED_PROMISE");
});

test("requires a JSON-serializable result", async () => {
  for (const expression of ["undefined", "1n", "Symbol('x')", "(() => { const x = {}; x.self = x; return x; })()"] ) {
    const result = await run(`export function handler() { return ${expression}; }`);
    assert.equal(result.success, false, expression);
    assert.equal(result.error?.code, "INVALID_RESULT", expression);
  }
});

test("keeps malicious serialization getters inside the interruptible guest", async () => {
  const result = await run(`export function handler() { return { get x() { while (true) {} } }; }`, {}, 50);
  assert.equal(result.success, false);
  assert.equal(result.error?.code, "EXECUTION_LIMIT");
});

test("keeps malicious error getters inside the interruptible guest", async () => {
  const result = await run(`export function handler() { throw { get message() { while (true) {} } }; }`, {}, 50);
  assert.equal(result.success, false);
  assert.equal(result.error?.code, "EXECUTION_LIMIT");
});

test("stack overflow fails inside QuickJS and does not poison the shared WASM module", async () => {
  const result = await run(`export function handler() { function recurse() { return recurse(); } return recurse(); }`);
  assert.equal(result.success, false);
  assert.equal(result.error?.code, "STACK_LIMIT");
  const healthy = await run(`export function handler() { return 42; }`);
  assert.equal(healthy.success, true);
  assert.equal(healthy.output, 42);
});

test("guest memory pressure fails and a subsequent invocation remains usable", async () => {
  const result = await run(`export function handler() { return new ArrayBuffer(128 * 1024 * 1024).byteLength; }`);
  assert.equal(result.success, false);
  assert.ok(["MEMORY_LIMIT", "RESOURCE_LIMIT", "EXECUTION_ERROR"].includes(result.error?.code ?? ""));
  const healthy = await run(`export function handler() { return "still healthy"; }`);
  assert.equal(healthy.output, "still healthy");
});

test("enforces input, source and UTF-8 output limits", async () => {
  const source = " ".repeat(SANDBOX_LIMITS.sourceBytes + 1) + "export function handler() { return 1; }";
  assert.equal(validateSandboxCode(QuickJS, source).error?.code, "SOURCE_TOO_LARGE");
  assert.equal((await run(`export function handler(event) { return event; }`, "a".repeat(SANDBOX_LIMITS.inputBytes))).error?.code, "INPUT_TOO_LARGE");
  const output = await run(`export function handler() { return "界".repeat(30000); }`);
  assert.equal(output.success, false);
  assert.equal(output.error?.code, "OUTPUT_TOO_LARGE");
});

test("bounds log volume and marks truncation", async () => {
  const result = await run(`export function handler() {
    for (let i = 0; i < 200; i++) console.log("界".repeat(2000));
    return true;
  }`);
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.equal(result.logsTruncated, true);
  assert.ok(result.logs.length <= SANDBOX_LIMITS.logEntries);
  const sizes = result.logs.map(log => new TextEncoder().encode(log.message).byteLength);
  assert.ok(sizes.every(size => size <= SANDBOX_LIMITS.logLineBytes));
  assert.ok(sizes.reduce((sum, size) => sum + size, 0) <= SANDBOX_LIMITS.logBytes);
});

test("each invocation has fresh globals and no previous log state", async () => {
  const code = `export function handler() { globalThis.count = (globalThis.count || 0) + 1; console.log(globalThis.count); return globalThis.count; }`;
  const first = await run(code);
  const second = await run(code);
  assert.equal(first.output, 1);
  assert.equal(second.output, 1);
  assert.equal(second.logs.length, 1);
});

test("guest mutation of global JSON and String does not replace result serialization", async () => {
  const result = await run(`export function handler() {
    JSON.stringify = () => "tampered";
    globalThis.String = () => "tampered";
    console.log({ safe: true });
    return { answer: 42 };
  }`);
  assert.equal(result.success, true);
  assert.deepEqual(result.output, { answer: 42 });
  assert.equal(result.logs[0].message, '{"safe":true}');
});
