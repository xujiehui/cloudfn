import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { executeSandbox, parseFileRequestJson, SANDBOX_LIMITS } from "../lib/sandbox-core";
import { FILE_LIMITS, type FileDispatch, type FileRequest } from "../lib/file-types";
import type { JsonValue, SandboxInput, SandboxResult } from "../lib/sandbox-types";
import type { SandboxCapabilities } from "../lib/storage-types";
import { SandboxPool } from "../deploy/sandbox-pool";

const QuickJS = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const input = (code: string, extra: Partial<SandboxInput> = {}): SandboxInput => ({
  code, event: {}, invocationId: "upload-sandbox", functionName: "uploads", version: 4, ...extra,
});
type Execute = (code: string, capabilities?: SandboxCapabilities, extra?: Partial<SandboxInput>) => Promise<SandboxResult>;
const run: Execute = (code, capabilities, extra) => executeSandbox(QuickJS, input(code, extra), capabilities);
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function both(t: TestContext, check: (execute: Execute) => Promise<void>) {
  await t.test("QuickJS", () => check(run));
  await t.test("Node worker RPC", async () => {
    const pool = new SandboxPool(1);
    try { await check((code, capabilities, extra) => pool.execute(input(code, extra), capabilities)); }
    finally { await pool.shutdown(); }
  });
}
const session: JsonValue = {
  uploadId: "upload_alpha", fileId: "file_alpha", status: "pending",
  uploadUrl: "/api/functions/example/files/uploads/upload_alpha/content?environment=test",
  expiresAt: "2026-11-01T03:00:00.000Z", file: null,
};
const createExpression = 'context.files.createUpload({ name: "avatar.png", size: 42, contentType: "image/png", requestId: "request_alpha" })';

test("upload session methods await JSON-only requests and results across both sandbox bridges", async t => {
  await both(t, async execute => {
    const requests: FileRequest[] = [];
    const files: FileDispatch = async request => {
      requests.push(request);
      await pause(3);
      if (request.op === "createUpload") return { ...session as object, reused: false } as JsonValue;
      if (request.op === "getUpload") return session;
      if (request.op === "cancelUpload") return { deleted: true, pending: false };
      return null;
    };
    const result = await execute(`export async function handler(event, context) {
      const options = { name: "avatar.png", size: 42, contentType: "image/png", requestId: "request_alpha" };
      const creating = context.files.createUpload(options);
      options.name = "changed-after-submission";
      options.size = 99;
      options.ownerId = event.ownerId;
      const created = await creating;
      const lookedUp = await context.files.getUpload(created.uploadId, event);
      const canceled = await context.files.cancelUpload(created.uploadId, event);
      created.status = "guest-only";
      try { context.files.createUpload = () => "fake"; } catch (_) {}
      return {
        promise: creating instanceof Promise, frozen: Object.isFrozen(context.files),
        lookedUp, canceled, native: [typeof fetch, typeof process, typeof require],
        mutationMethods: [typeof context.files.put, typeof context.files.delete],
        environment: context.environment
      };
    }`, { files }, { event: { ownerId: "other", functionId: "other", environment: "production" } });
    assert.equal(result.success, true, JSON.stringify(result.error));
    assert.deepEqual(result.output, {
      promise: true, frozen: true, lookedUp: session, canceled: { deleted: true, pending: false },
      native: ["undefined", "undefined", "undefined"], mutationMethods: ["undefined", "undefined"], environment: "test",
    });
    assert.deepEqual(requests, [
      { op: "createUpload", name: "avatar.png", size: 42, contentType: "image/png", requestId: "request_alpha" },
      { op: "getUpload", uploadId: "upload_alpha" },
      { op: "cancelUpload", uploadId: "upload_alpha" },
    ]);
    assert.equal((session as { status: string }).status, "pending");
  });
});

test("upload options reject scope, bytes, accessors, prototypes and invalid primitive boundaries before dispatch", async () => {
  let submitted = 0;
  const base = '{ name: "safe.txt", size: 1, requestId: "request_alpha" }';
  const invalidOptions = [
    "undefined", "null", "[]", "1", '"text"', "new Date()", "function () {}",
    "Object.create({ name: 'safe.txt', size: 1, requestId: 'request_alpha' })",
    '{ name: "safe.txt", size: 1 }',
    '{ size: 1, requestId: "request_alpha" }',
    '{ name: "safe.txt", requestId: "request_alpha" }',
    ...["ownerId", "functionId", "environment", "objectKey", "uploadUrl", "bytes", "body", "base64", "op", "fileId", "uploadId"].map(key => "Object.assign(" + base + ", { " + key + ': "forged" })'),
    'Object.assign(' + base + ', { [Symbol("scope")]: "forged" })',
    'Object.defineProperty(' + base + ', "size", { value: 1, enumerable: false })',
    '{ get name() { while (true) {} }, size: 1, requestId: "request_alpha" }',
    '{ name: "safe.txt", get size() { throw new Error("getter executed"); }, requestId: "request_alpha" }',
    '{ name: "safe.txt", size: 1, requestId: "request_alpha", toJSON() { throw new Error("hook executed"); } }',
    ...["undefined", "null", "1", '""', '"   "', '"dir/file"', '"dir\\\\file"', '"bad\\nname"', '"bad\\u0000name"', '"bad\\ufffdname"', '"\\ud800"', '"\\udc00"', '"界".repeat(67)', '"😀".repeat(51)'].map(name => '{ name: ' + name + ', size: 1, requestId: "request_alpha" }'),
    ...["null", '"1"', "-1", "1.5", "NaN", "Infinity", "9007199254740992"].map(size => '{ name: "safe.txt", size: ' + size + ', requestId: "request_alpha" }'),
    ...['""', "null", "1", '"../other"', '"界"', '"x".repeat(129)'].map(requestId => '{ name: "safe.txt", size: 1, requestId: ' + requestId + " }"),
    ...["null", "{}", '""', '"text"', '"text/plain; charset=utf-8"', '"text/\\r\\nsecret"', '"a".repeat(100) + "/b"'].map(contentType => '{ name: "safe.txt", size: 1, requestId: "request_alpha", contentType: ' + contentType + " }"),
  ];
  for (const options of invalidOptions) {
    const result = await run(`export async function handler(event, context) { return await context.files.createUpload(${options}); }`,
      { files: async () => { submitted++; return null; } });
    assert.equal(result.error?.code, "FILE_INVALID_REQUEST", options);
  }
  const large = await run(`export async function handler(event, context) {
    return await context.files.createUpload({ name: "safe.txt", size: ${FILE_LIMITS.fileBytes + 1}, requestId: "request_alpha" });
  }`, { files: async () => { submitted++; return null; } });
  assert.equal(large.error?.code, "FILE_TOO_LARGE");
  for (const method of ["getUpload", "cancelUpload"]) {
    for (const identifier of ["undefined", "null", "1", "{}", '""', '"../private"', '"界"', '"x".repeat(129)']) {
      const result = await run(`export async function handler(event, context) { return await context.files.${method}(${identifier}); }`,
        { files: async () => { submitted++; return null; } });
      assert.equal(result.error?.code, "FILE_INVALID_REQUEST", method + identifier);
    }
  }
  assert.equal(submitted, 0);
  const proxy = await run(`export async function handler(event, context) {
    return await context.files.createUpload(new Proxy({}, { getOwnPropertyDescriptor() { while (true) {} }, ownKeys() { return ["name"]; } }));
  }`, { files: async () => { submitted++; return null; } }, { timeoutMs: 50 });
  assert.equal(proxy.error?.code, "EXECUTION_LIMIT");
  assert.equal(submitted, 0);
});

test("host upload parser independently validates every operation and normalizes bounded names", () => {
  const valid = { op: "createUpload", name: "e\u0301".repeat(100), size: FILE_LIMITS.fileBytes, contentType: "a".repeat(48) + "/" + "b".repeat(51), requestId: "r".repeat(128) };
  assert.deepEqual(parseFileRequestJson(JSON.stringify(valid)), { ...valid, name: "é".repeat(100) });
  assert.deepEqual(parseFileRequestJson('{"op":"createUpload","name":"empty","size":0,"requestId":"r"}'), { op: "createUpload", name: "empty", size: 0, requestId: "r" });
  for (const op of ["getUpload", "cancelUpload"]) {
    assert.deepEqual(parseFileRequestJson(JSON.stringify({ op, uploadId: "upload_alpha" })), { op, uploadId: "upload_alpha" });
    for (const bad of [{ op, fileId: "file_alpha" }, { op, uploadId: "../private" }, { op, uploadId: "upload_alpha", environment: "production" }]) {
      assert.throws(() => parseFileRequestJson(JSON.stringify(bad)), { code: "FILE_INVALID_REQUEST" });
    }
  }
  for (const change of [
    { name: "" }, { name: "bad/name" }, { name: "\ud800" }, { name: "界".repeat(67) }, { name: "\ufffd" },
    { size: null }, { size: -1 }, { size: 1.5 }, { size: 9007199254740992 },
    { requestId: null }, { requestId: "" }, { requestId: "x".repeat(129) },
    { contentType: null }, { contentType: "text/plain; charset=utf-8" }, { contentType: "x".repeat(100) + "/b" },
    { ownerId: "other" }, { functionId: "other" }, { environment: "production" }, { bytes: "secret" }, { objectKey: "objects/private" },
  ]) assert.throws(() => parseFileRequestJson(JSON.stringify({ ...valid, ...change })), { code: "FILE_INVALID_REQUEST" }, JSON.stringify(change));
  assert.throws(() => parseFileRequestJson(JSON.stringify({ ...valid, size: FILE_LIMITS.fileBytes + 1 })), { code: "FILE_TOO_LARGE" });
  assert.throws(() => parseFileRequestJson('{"op":"createUpload","name":"a","size":1,"requestId":"r","__proto__":{"ownerId":"other"}}'), { code: "FILE_INVALID_REQUEST" });
  assert.throws(() => parseFileRequestJson(JSON.stringify({ ...valid, name: "界".repeat(23000) })), { code: "FILE_REQUEST_TOO_LARGE" });
});

test("captured intrinsics protect normalized upload snapshots without invoking guest hooks", async () => {
  const requests: FileRequest[] = [];
  const result = await run(`export async function handler(event, context) {
    JSON.stringify = () => "forged";
    Object.getOwnPropertyDescriptor = () => ({ enumerable: true, value: "forged" });
    Reflect.ownKeys = () => [];
    String.prototype.normalize = () => "forged";
    String.prototype.trim = () => "forged";
    String.prototype.isWellFormed = () => true;
    String.prototype.charCodeAt = () => 65;
    Number.isSafeInteger = () => true;
    RegExp.prototype.test = () => true;
    Object.prototype.toJSON = () => { throw new Error("serialization hook"); };
    let invalid;
    try { await context.files.createUpload({ name: "safe", size: 1, requestId: "../bad" }); }
    catch (error) { invalid = error.code; }
    const options = Object.create(null);
    options.name = "e\\u0301".repeat(100);
    options.size = 0;
    options.contentType = undefined;
    options.requestId = "safe";
    const created = await context.files.createUpload(options);
    delete Object.prototype.toJSON;
    return { created, invalid };
  }`, { files: async request => { requests.push(request); return session; } });
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(result.output, { created: session, invalid: "FILE_INVALID_REQUEST" });
  assert.deepEqual(requests, [{ op: "createUpload", name: "é".repeat(100), size: 0, requestId: "safe" }]);
});

test("both upload bridges preserve public business codes while removing sensitive host diagnostics", async t => {
  const codes = ["FILE_UPLOADS_DISABLED", "FILE_TOO_LARGE", "FILE_QUOTA_EXCEEDED", "IDEMPOTENCY_CONFLICT", "FILE_RATE_LIMIT", "FILE_CONFLICT",
    "FILE_NOT_FOUND", "FILE_CLOSED", "UPLOAD_IN_PROGRESS", "UPLOAD_CANCELLED", "UPLOAD_TIMEOUT", "FILE_SIZE_MISMATCH", "FILE_TYPE_MISMATCH",
    "FILE_CONTENT_MISSING", "FILE_NOT_READY", "FILE_INTERNAL_SECRET", "ERR_SQL", "THROWING_CODE"];
  await both(t, async execute => {
    const result = await execute(`export async function handler(event, context) {
      const results = [];
      for (const requestId of event.codes) {
        try { await context.files.createUpload({ name: "safe", size: 1, requestId }); }
        catch (error) { results.push({ code: error.code, message: error.message }); }
      }
      return results;
    }`, { files: request => {
      const error = Object.assign(new Error("SECRET_SQL /host/private ADMIN_TOKEN=secret"), { code: request.requestId });
      if (request.requestId === "THROWING_CODE") Object.defineProperty(error, "code", { get() { throw new Error("HOST_SECRET"); } });
      if (request.requestId === "FILE_UPLOADS_DISABLED") throw error;
      return Promise.reject(error);
    } }, { event: { codes } });
    assert.equal(result.success, true, JSON.stringify(result.error));
    const errors = result.output as Array<{ code: string; message: string }>;
    assert.equal(errors.length, codes.length);
    for (let i = 0; i < codes.length; i++) {
      assert.equal(errors[i].code, i < codes.length - 3 ? codes[i] : "FILE_STORAGE_UNAVAILABLE");
      assert.doesNotMatch(errors[i].message, /SECRET|SQL|private|ADMIN_TOKEN|host/);
    }
  });
});

test("upload sessions share all twenty operations with metadata and JSON storage in both bridges", async t => {
  await both(t, async execute => {
    for (const last of ['files.cancelUpload("upload_alpha")', 'storage.set("last", true)']) {
      let submitted = 0;
      const result = await execute(`export async function handler(event, context) {
        for (let i = 0; i < 4; i++) {
          await context.storage.set("key", i);
          await context.files.get("file_alpha");
          await context.files.list();
          await context.files.createUpload({ name: "safe", size: 1, requestId: "r" + i });
          await context.files.getUpload("upload_alpha");
        }
        return await context.${last};
      }`, { files: async () => { submitted++; return null; }, storage: async () => { submitted++; return null; } });
      assert.equal(result.error?.code, last.startsWith("files") ? "FILE_OPERATION_LIMIT" : "STORAGE_OPERATION_LIMIT");
      assert.equal(submitted, SANDBOX_LIMITS.storageCalls);
    }
  });
});

test("new upload operations share four in-flight slots and correlate out-of-order responses", async t => {
  await both(t, async execute => {
    const values = ["stored", "created", "looked-up", "canceled"];
    let next = 0, active = 0, maximum = 0;
    const dispatch = async () => {
      const index = next++;
      maximum = Math.max(maximum, ++active);
      await pause([20, 3, 12, 6][index]);
      active--;
      return values[index];
    };
    const code = `export async function handler(event, context) {
      return await Promise.all([
        context.storage.set("key", 1),
        context.files.createUpload({ name: "safe", size: 1, requestId: "r" }),
        context.files.getUpload("upload_alpha"), context.files.cancelUpload("upload_alpha")
      ]);
    }`;
    const result = await execute(code, { files: dispatch, storage: dispatch });
    assert.deepEqual(result.output, values);
    assert.equal(maximum, 4);
    const waiting = deferred<JsonValue>();
    let submitted = 0;
    const limited = await execute(code.replace('context.files.cancelUpload("upload_alpha")', 'context.files.cancelUpload("upload_alpha"), context.files.getUpload("upload_beta")'),
      { files: () => { submitted++; return waiting.promise; }, storage: () => { submitted++; return waiting.promise; } });
    assert.equal(limited.error?.code, "FILE_CONCURRENCY_LIMIT");
    assert.equal(submitted, 4);
    waiting.resolve(null);
    await pause(0);
  });
});

test("upload methods retain capability availability and UTF-8 envelope boundaries", async t => {
  await both(t, async execute => {
    const unavailable = await execute(`export async function handler(event, context) {
      const codes = [];
      for (const call of [
        () => context.files.createUpload({ name: "safe", size: 0, requestId: "r" }),
        () => context.files.getUpload("upload_alpha"), () => context.files.cancelUpload("upload_alpha")
      ]) { try { await call(); } catch (error) { codes.push(error.code); } }
      return codes;
    }`);
    assert.deepEqual(unavailable.output, ["FILE_STORAGE_UNAVAILABLE", "FILE_STORAGE_UNAVAILABLE", "FILE_STORAGE_UNAVAILABLE"]);
    let submitted = 0;
    const request = await execute('export async function handler(e,c) { return await c.files.getUpload("界".repeat(23000)); }',
      { files: async () => { submitted++; return null; } });
    assert.equal(request.error?.code, "FILE_REQUEST_TOO_LARGE");
    assert.equal(submitted, 0);
    const code = `export async function handler(event, context) { return await ${createExpression}; }`;
    assert.equal((await execute(code, { files: async () => ({ uploadUrl: "界".repeat(23000) }) })).error?.code, "FILE_RESPONSE_TOO_LARGE");
    assert.equal((await execute(code, { files: async () => undefined as unknown as JsonValue })).error?.code, "FILE_INVALID_RESPONSE");
  });
});

test("upload calls use wall deadlines and disposed VMs never issue late session mutations", async () => {
  const healthy = await run(`export async function handler(event, context) { return await ${createExpression}; }`,
    { files: async () => { await pause(80); return session; } }, { timeoutMs: 50, wallTimeoutMs: 500 });
  assert.equal(healthy.success, true, JSON.stringify(healthy.error));
  const stalled = deferred<JsonValue>();
  const requests: FileRequest[] = [];
  const timeout = await run(`export async function handler(event, context) {
    const created = await ${createExpression};
    return await context.files.cancelUpload(created.uploadId);
  }`, { files: request => { requests.push(request); return stalled.promise; } }, { wallTimeoutMs: 30 });
  assert.equal(timeout.error?.code, "EXECUTION_TIMEOUT");
  stalled.resolve(session);
  await pause(5);
  assert.equal(requests.length, 1);
  for (const initial of [createExpression, 'context.files.getUpload("upload_alpha")', 'context.files.cancelUpload("upload_alpha")']) {
    const waiting = deferred<JsonValue>();
    let files = 0, writes = 0;
    const returned = await run(`export function handler(event, context) {
      ${initial}.then(() => Promise.all([
        context.files.createUpload({ name: "late", size: 1, requestId: "late" }),
        context.files.cancelUpload("upload_alpha"), context.storage.set("late", true)
      ]));
      return "finished";
    }`, { files: () => { files++; return waiting.promise; }, storage: async () => { writes++; return null; } });
    assert.equal(returned.output, "finished");
    waiting.resolve(session);
    await pause(5);
    assert.equal(files, 1);
    assert.equal(writes, 0);
  }
  assert.equal((await run('export function handler() { return "healthy"; }')).output, "healthy");
});

test("Node upload RPC discards late results and errors after completion or a hard deadline", async () => {
  const pool = new SandboxPool(1, 900);
  try {
    const waiting = deferred<JsonValue>();
    let submitted = 0;
    const returned = await pool.execute(input(`export function handler(event, context) {
      ${createExpression}.then(() => context.files.cancelUpload("upload_alpha"));
      return "finished";
    }`), { files: () => { submitted++; return waiting.promise; } });
    assert.equal(returned.output, "finished");
    waiting.resolve(session);
    await pause(5);
    assert.equal(submitted, 1);
    const stalled = deferred<JsonValue>();
    const timeout = await pool.execute(input('export async function handler(e,c) { return await c.files.cancelUpload("upload_alpha"); }'),
      { files: () => { submitted++; return stalled.promise; } });
    assert.equal(timeout.error?.code, "HARD_TIMEOUT");
    assert.equal(submitted, 2);
    stalled.reject(Object.assign(new Error("LATE_SECRET /private"), { code: "FILE_CONFLICT" }));
    await pause(5);
    assert.equal((await pool.execute(input('export function handler() { return "healthy"; }'))).output, "healthy");
  } finally { await pool.shutdown(); }
});
