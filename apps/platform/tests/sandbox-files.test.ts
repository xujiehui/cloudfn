import assert from "node:assert/strict";
import { test } from "node:test";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { executeSandbox, parseFileRequestJson, SANDBOX_LIMITS, validateSandboxCode } from "../lib/sandbox-core";
import type { FileDispatch, FileRequest } from "../lib/file-types";
import type { JsonValue, SandboxInput } from "../lib/sandbox-types";
import type { SandboxCapabilities, StorageRequest } from "../lib/storage-types";
import { SandboxPool } from "../deploy/sandbox-pool";

const QuickJS = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const input = (code: string, extra: Partial<SandboxInput> = {}): SandboxInput => ({
  code, event: {}, invocationId: "files-test", functionName: "files", version: 3, ...extra,
});
const run = (code: string, capabilities?: SandboxCapabilities, extra: Partial<SandboxInput> = {}) =>
  executeSandbox(QuickJS, input(code, extra), capabilities);
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const fixture: JsonValue = {
  id: "file_alpha", name: "头像.png", contentType: "image/png", size: 42,
  revision: "revision-alpha", status: "ready", createdAt: "2026-10-31T03:00:00.000Z",
  updatedAt: "2026-10-31T03:00:00.000Z", downloadPath: "/api/functions/example/files/file_alpha/content?environment=test",
};

test("file capability returns awaited metadata, missing null and paged results", async () => {
  const requests: FileRequest[] = [];
  const files: FileDispatch = async request => {
    requests.push(request);
    await pause(4);
    return request.op === "list" ? { items: [fixture], nextCursor: "next" } : request.fileId === "missing" ? null : fixture;
  };
  const result = await run(`export async function handler(event, context) {
    const missing = await context.files.get("missing");
    const file = await context.files.get("file_alpha");
    const page = await context.files.list({ prefix: "头像", cursor: "previous", limit: 5 });
    const firstPage = await context.files.list();
    return { missing, file, page, firstPage };
  }`, { files });
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(result.output, { missing: null, file: fixture, page: { items: [fixture], nextCursor: "next" }, firstPage: { items: [fixture], nextCursor: "next" } });
  assert.deepEqual(requests, [
    { op: "get", fileId: "missing" }, { op: "get", fileId: "file_alpha" },
    { op: "list", prefix: "头像", cursor: "previous", limit: 5 }, { op: "list" },
  ]);
});

test("files exposes a frozen metadata and upload-session API whose scope cannot be changed by event", async () => {
  const requests: FileRequest[] = [];
  const code = `export async function handler(event, context) {
    try { context.environment = "production"; } catch (_) {}
    try { context.files.get = () => "fake"; } catch (_) {}
    return {
      frozen: Object.isFrozen(context.files), keys: Object.keys(context.files),
      environment: context.environment,
      result: await context.files.get("file_alpha", event)
    };
  }`;
  const [testResult, productionResult] = await Promise.all([
    run(code, { files: async request => { requests.push(request); await pause(8); return "test-only"; } }, { event: { ownerId: "other", environment: "production" } }),
    run(code, { files: async request => { requests.push(request); return "production-only"; } }, { environment: "production" }),
  ]);
  assert.deepEqual(testResult.output, { frozen: true, keys: ["get", "list", "createUpload", "getUpload", "cancelUpload"], environment: "test", result: "test-only" });
  assert.deepEqual(productionResult.output, { frozen: true, keys: ["get", "list", "createUpload", "getUpload", "cancelUpload"], environment: "production", result: "production-only" });
  assert.deepEqual(requests, [{ op: "get", fileId: "file_alpha" }, { op: "get", fileId: "file_alpha" }]);
});

test("files rejects invalid, scope-changing and accessor options before host dispatch", async () => {
  let submitted = 0;
  const expressions: Array<[string, string]> = [
    ["context.files.get(1)", "FILE_INVALID_REQUEST"],
    ["context.files.get('')", "FILE_INVALID_REQUEST"],
    ["context.files.get('../private')", "FILE_INVALID_REQUEST"],
    ["context.files.list(null)", "FILE_INVALID_REQUEST"],
    ["context.files.list([])", "FILE_INVALID_REQUEST"],
    ["context.files.list({ environment: 'production' })", "FILE_INVALID_REQUEST"],
    ["context.files.list({ ownerId: 'someone-else' })", "FILE_INVALID_REQUEST"],
    ["context.files.list({ functionId: 'other' })", "FILE_INVALID_REQUEST"],
    ["context.files.list({ prefix: {} })", "FILE_INVALID_REQUEST"],
    ["context.files.list({ prefix: '界'.repeat(67) })", "FILE_INVALID_REQUEST"],
    ["context.files.list({ cursor: 1 })", "FILE_INVALID_CURSOR"],
    ["context.files.list({ cursor: '' })", "FILE_INVALID_CURSOR"],
    ["context.files.list({ limit: 0 })", "FILE_INVALID_REQUEST"],
    ["context.files.list({ limit: 51 })", "FILE_INVALID_REQUEST"],
    ["context.files.list({ limit: NaN })", "FILE_INVALID_REQUEST"],
    ["context.files.list({ limit: 1.5 })", "FILE_INVALID_REQUEST"],
    ["context.files.list({ get prefix() { while (true) {} } })", "FILE_INVALID_REQUEST"],
    ["context.files.list(Object.create({ prefix: 'hidden' }))", "FILE_INVALID_REQUEST"],
    ["context.files.list(Object.defineProperty({}, 'limit', { value: 2 }))", "FILE_INVALID_REQUEST"],
    ["context.files.list({ [Symbol('scope')]: 'anything' })", "FILE_INVALID_REQUEST"],
  ];
  for (const [expression, errorCode] of expressions) {
    const result = await run(`export async function handler(event, context) { return await ${expression}; }`, { files: async () => { submitted++; return null; } });
    assert.equal(result.error?.code, errorCode, expression);
  }
  assert.equal(submitted, 0);
  const proxy = await run(`export async function handler(event, context) {
    return await context.files.list(new Proxy({}, { ownKeys() { while (true) {} } }));
  }`, { files: async () => null }, { timeoutMs: 50 });
  assert.equal(proxy.error?.code, "EXECUTION_LIMIT");
});

test("host file parser rejects mutation ops and forged scope even outside guest validation", () => {
  for (const request of [
    { op: "delete", fileId: "file_alpha" }, { op: "set", fileId: "file_alpha", value: 1 },
    { op: "get", fileId: "file_alpha", ownerId: "other" },
    { op: "get", fileId: "file_alpha", environment: "production" },
    { op: "list", prefix: "", objectKey: "objects/other" },
    { op: "list", cursor: 1 }, { op: "list", limit: -1 },
  ]) {
    assert.throws(() => parseFileRequestJson(JSON.stringify(request)), { code: request.cursor === 1 ? "FILE_INVALID_CURSOR" : "FILE_INVALID_REQUEST" });
  }
  assert.throws(() => parseFileRequestJson('{"op":"list","__proto__":{"ownerId":"other"}}'), { code: "FILE_INVALID_REQUEST" });
  assert.deepEqual(parseFileRequestJson('{"op":"list","prefix":"","cursor":null,"limit":50}'), { op: "list", prefix: "", cursor: null, limit: 50 });
});

test("storage and files share the twenty-operation budget in both orders", async () => {
  for (const last of ["files.get('file_alpha')", "storage.get('json-key')"]) {
    let submitted = 0;
    const result = await run(`export async function handler(event, context) {
      for (let i = 0; i < 10; i++) {
        await context.files.get("file_alpha");
        await context.storage.get("json-key");
      }
      return await context.${last};
    }`, { files: async () => { submitted++; return null; }, storage: async () => { submitted++; return null; } });
    assert.equal(result.error?.code, last.startsWith("files") ? "FILE_OPERATION_LIMIT" : "STORAGE_OPERATION_LIMIT");
    assert.equal(submitted, SANDBOX_LIMITS.storageCalls);
  }
});

test("storage and files share four in-flight slots and preserve mixed result ordering", async () => {
  let inflight = 0;
  let maximum = 0;
  const dispatch = async (value: JsonValue) => {
    maximum = Math.max(maximum, ++inflight);
    await pause(5);
    inflight--;
    return value;
  };
  const result = await run(`export async function handler(event, context) {
    return await Promise.all([
      context.files.get("file_a"), context.storage.get("a"),
      context.files.get("file_b"), context.storage.get("b")
    ]);
  }`, { files: request => dispatch(request.fileId!), storage: request => dispatch(request.key!) });
  assert.deepEqual(result.output, ["file_a", "a", "file_b", "b"]);
  assert.equal(maximum, 4);
  const pending = deferred<JsonValue>();
  let submitted = 0;
  const failed = await run(`export async function handler(event, context) {
    return await Promise.all([
      context.files.get("file_a"), context.storage.get("a"),
      context.files.get("file_b"), context.storage.get("b"),
      context.files.list()
    ]);
  }`, { files: () => { submitted++; return pending.promise; }, storage: () => { submitted++; return pending.promise; } });
  assert.equal(failed.error?.code, "FILE_CONCURRENCY_LIMIT");
  assert.equal(submitted, 4);
  pending.resolve(null);
  await pause(0);
});

test("files preserves only safe host error codes and is unavailable without its capability", async () => {
  const code = `export async function handler(event, context) { return await context.files.get("file_alpha"); }`;
  assert.equal((await run(code)).error?.code, "FILE_STORAGE_UNAVAILABLE");
  for (const errorCode of ["FILE_INVALID_REQUEST", "FILE_INVALID_CURSOR", "FILE_NOT_FOUND", "FILE_CLOSED", "FILE_STORAGE_UNAVAILABLE", "FILE_OPERATION_LIMIT"]) {
    for (const asynchronous of [false, true]) {
      const files: FileDispatch = () => {
        const error = Object.assign(new Error("SECRET_SQL /host/private/storage token=secret"), { code: errorCode });
        if (asynchronous) return Promise.reject(error);
        throw error;
      };
      const result = await run(code, { files });
      assert.equal(result.error?.code, errorCode);
      assert.doesNotMatch(result.error?.message ?? "", /SECRET|private|token|host/);
    }
  }
  const unknown = await run(code, { files: async () => { throw new Error("HOST_SECRET"); } });
  assert.equal(unknown.error?.code, "FILE_STORAGE_UNAVAILABLE");
  assert.doesNotMatch(unknown.error?.message ?? "", /HOST_SECRET/);
  const caught = await run(`export async function handler(event, context) {
    try { await context.files.get("file_alpha"); } catch (error) { return { name: error.name, code: error.code, message: error.message }; }
  }`);
  assert.equal((caught.output as { name: string }).name, "Error");
  assert.equal((caught.output as { code: string }).code, "FILE_STORAGE_UNAVAILABLE");
  assert.equal((await run(`export function handler() { throw Object.assign(new Error("guest"), { code: "FILE_INTERNAL_SECRET" }); }`)).error?.code, "EXECUTION_ERROR");
});

test("file request and response envelopes enforce UTF-8 bytes and valid JSON", async () => {
  let submitted = 0;
  const tooLarge = await run(`export async function handler(event, context) { return await context.files.get("界".repeat(23000)); }`, { files: async () => { submitted++; return null; } });
  assert.equal(tooLarge.error?.code, "FILE_REQUEST_TOO_LARGE");
  assert.equal(submitted, 0);
  const response = await run(`export async function handler(event, context) { return await context.files.list(); }`, { files: async () => ({ items: ["界".repeat(23000)], nextCursor: null }) });
  assert.equal(response.error?.code, "FILE_RESPONSE_TOO_LARGE");
  const invalid = await run(`export async function handler(event, context) { return await context.files.get("file_alpha"); }`, { files: async () => undefined as unknown as JsonValue });
  assert.equal(invalid.error?.code, "FILE_INVALID_RESPONSE");
});

test("captured intrinsics protect file requests and results from guest mutation", async () => {
  const requests: FileRequest[] = [];
  const result = await run(`export async function handler(event, context) {
    JSON.stringify = () => "tampered";
    JSON.parse = () => "tampered";
    Object.prototype.toJSON = () => { throw new Error("must not run"); };
    const file = await context.files.list({ prefix: "safe", cursor: null, limit: 1 });
    delete Object.prototype.toJSON;
    return file;
  }`, { files: async request => { requests.push(request); return fixture; } });
  assert.deepEqual(result.output, fixture);
  assert.deepEqual(requests, [{ op: "list", prefix: "safe", cursor: null, limit: 1 }]);
});

test("file reads use wall time, never revive disposed VMs and cannot run detached writes", async () => {
  const healthy = await run(`export async function handler(event, context) { return await context.files.get("file_slow"); }`, { files: async () => { await pause(80); return true; } }, { timeoutMs: 50, wallTimeoutMs: 500 });
  assert.equal(healthy.success, true, JSON.stringify(healthy.error));
  const stalled = deferred<JsonValue>();
  const timedOut = await run(`export async function handler(event, context) { return await context.files.get("file_slow"); }`, { files: () => stalled.promise }, { wallTimeoutMs: 30 });
  assert.equal(timedOut.error?.code, "EXECUTION_TIMEOUT");
  stalled.reject(Object.assign(new Error("LATE_SECRET"), { code: "FILE_STORAGE_UNAVAILABLE" }));
  await pause(0);
  const detached = deferred<JsonValue>();
  const writes: StorageRequest[] = [];
  const returned = await run(`export function handler(event, context) {
    context.files.get("file_alpha").then(() => context.storage.set("late", true));
    return "finished";
  }`, { files: () => detached.promise, storage: async request => { writes.push(request); return null; } });
  assert.equal(returned.output, "finished");
  detached.resolve(fixture);
  await pause(5);
  assert.equal(writes.length, 0);
  assert.equal((await run(`export function handler() { return "healthy"; }`)).output, "healthy");
  assert.equal(validateSandboxCode(QuickJS, `while(true) {} export async function handler(e,c) { return await c.files.list(); }`).valid, true);
});

test("Node RPC supports mixed file and JSON calls without cloning host capabilities", async () => {
  const pool = new SandboxPool(1);
  const requests: Array<FileRequest | StorageRequest> = [];
  try {
    const result = await pool.execute(input(`export async function handler(event, context) {
      const file = await context.files.get("file_alpha");
      await context.storage.set("profile", { avatarFileId: file.id });
      return await Promise.all([context.files.list(), context.storage.get("profile")]);
    }`), {
      files: async request => { requests.push(request); await pause(4); return request.op === "list" ? { items: [fixture], nextCursor: null } : fixture; },
      storage: async request => { requests.push(request); await pause(4); return request.op === "get" ? { avatarFileId: "file_alpha" } : null; },
    });
    assert.equal(result.success, true, JSON.stringify(result.error));
    assert.deepEqual(result.output, [{ items: [fixture], nextCursor: null }, { avatarFileId: "file_alpha" }]);
    assert.equal(requests.length, 4);
    assert.deepEqual(requests[1], { op: "set", key: "profile", value: { avatarFileId: "file_alpha" } });
  } finally { await pool.shutdown(); }
});

test("Node file RPC enforces safe errors, byte bounds and combined operation limits", async () => {
  const pool = new SandboxPool(1);
  try {
    const code = input(`export async function handler(event, context) { return await context.files.get("file_alpha"); }`);
    assert.equal((await pool.execute(code)).error?.code, "FILE_STORAGE_UNAVAILABLE");
    const failed = await pool.execute(code, { files: async () => { throw Object.assign(new Error("SECRET /host/files"), { code: "FILE_NOT_FOUND" }); } });
    assert.equal(failed.error?.code, "FILE_NOT_FOUND");
    assert.doesNotMatch(failed.error?.message ?? "", /SECRET|host/);
    const oversized = await pool.execute(code, { files: async () => "界".repeat(23000) });
    assert.equal(oversized.error?.code, "FILE_RESPONSE_TOO_LARGE");
    let submitted = 0;
    const limited = await pool.execute(input(`export async function handler(event, context) {
      for (let i = 0; i < 10; i++) { await context.files.list(); await context.storage.get("x"); }
      return await context.files.list();
    }`), { files: async () => { submitted++; return null; }, storage: async () => { submitted++; return null; } });
    assert.equal(limited.error?.code, "FILE_OPERATION_LIMIT");
    assert.equal(submitted, 20);
  } finally { await pool.shutdown(); }
});

test("Node file RPC closes on completion and hard timeout without submitting late work", async () => {
  const pool = new SandboxPool(1, 650);
  const waiting = deferred<JsonValue>();
  let writes = 0;
  try {
    const result = await pool.execute(input(`export function handler(event, context) {
      context.files.get("file_alpha").then(() => context.storage.set("late", true));
      return "finished";
    }`), { files: () => waiting.promise, storage: async () => { writes++; return null; } });
    assert.equal(result.output, "finished");
    waiting.resolve(fixture);
    await pause(5);
    assert.equal(writes, 0);
    const stalled = deferred<JsonValue>();
    let submitted = 0;
    const timeout = await pool.execute(input(`export async function handler(event, context) { return await context.files.list(); }`), { files: () => { submitted++; return stalled.promise; } });
    assert.equal(submitted, 1);
    assert.equal(timeout.error?.code, "HARD_TIMEOUT");
    stalled.resolve(null);
    await pause(5);
  } finally { await pool.shutdown(); }
});
