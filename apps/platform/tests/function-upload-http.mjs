import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createUploadClient } from "../public/cloudfn-upload.js";

// Exercise the public SDK, real HTTP authentication, QuickJS workers, SQLite
// and private file adapter together. No existing site or account data is used.
const socket = createServer();
await new Promise((yes, no) => { socket.once("error", no); socket.listen(0, "127.0.0.1", yes); });
const port = socket.address().port;
await new Promise(yes => socket.close(yes));
const root = await mkdtemp(join(tmpdir(), "cloudfn-function-upload-"));
const token = randomBytes(32).toString("hex");
const origin = `http://127.0.0.1:${port}`;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const code = await readFile(new URL("../examples/function-upload.js", import.meta.url), "utf8");
let child;

async function start(uploads = true) {
  child = spawn(process.execPath, ["--import", "tsx", "deploy/server.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, ADMIN_TOKEN: token, PORT: String(port), HOST: "127.0.0.1", PUBLIC_ORIGIN: origin,
      DB_PATH: join(root, "database.sqlite"), FILES_DIR: join(root, "files"), FILE_UPLOADS_ENABLED: String(uploads) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((yes, no) => {
    let diagnostic = "";
    const timer = setTimeout(() => no(new Error("Upload HTTP readiness timeout: " + diagnostic)), 15_000);
    child.stderr.on("data", data => { diagnostic = (diagnostic + String(data)).slice(-5000); });
    child.stdout.on("data", data => { if (String(data).includes("is listening")) { clearTimeout(timer); yes(); } });
    child.once("exit", status => { clearTimeout(timer); no(new Error(`Upload HTTP server exited (${status}): ${diagnostic}`)); });
    child.once("error", no);
  });
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  await exited; clearTimeout(timer);
}
async function call(path, { method = "GET", json, bytes, auth = true, headers = {} } = {}) {
  return fetch(origin + path, { method, redirect: "manual", headers: {
    ...(auth ? { authorization: `Bearer ${token}` } : {}),
    ...(json === undefined ? {} : { "content-type": "application/json" }), ...headers,
  }, ...(json === undefined ? bytes === undefined ? {} : { body: bytes } : { body: JSON.stringify(json) }) });
}
async function data(path, options, expected = 200) {
  const result = await call(path, options); const value = await result.json();
  assert.equal(result.status, expected, JSON.stringify(value)); return value;
}
const invoke = (body, expected = 200, name = "file-upload") => data(`/f/${name}`, { method: "POST", json: body }, expected);
const client = (implementation = fetch) => createUploadClient({
  endpoint: origin + "/f/file-upload", fetch: implementation, headers: { authorization: `Bearer ${token}` },
});

try {
  await start();
  assert.equal((await data("/api/health", { auth: false })).version, "0.7.0");
  const fn = (await data("/api/functions", { method: "POST", json: { name: "file-upload", template: "upload" } }, 201)).function;
  const detail = await data(`/api/functions/${fn.id}`);
  assert.equal(detail.function.draftCode.trim(), code.trim());
  const second = (await data("/api/functions", { method: "POST", json: { name: "other-upload", template: "upload" } }, 201)).function;
  await data(`/api/functions/${fn.id}/publish`, { method: "POST", json: { code } }, 201);
  await data(`/api/functions/${second.id}/publish`, { method: "POST", json: { code } }, 201);
  const runtime = (await data("/api/functions")).runtime;
  assert.deepEqual(runtime.files.methods, ["get", "list", "createUpload", "getUpload", "cancelUpload"]);
  assert.equal((await call("/f/file-upload", { method: "POST", json: {}, auth: false })).status, 401);
  assert.equal((await call("/f/file-upload", { method: "POST", json: {}, headers: { origin: "https://other.invalid" } })).status, 403);

  const fields = { name: "isolated.bin", size: 3, contentType: "application/octet-stream", requestId: randomUUID() };
  const debug = async event => data(`/api/functions/${fn.id}/test`, { method: "POST", json: { code, event: { method: "POST", ...event } } });
  const testInvocation = (await debug({ body: { action: "createUpload", ...fields }, environment: "production" })).invocation;
  assert.equal(testInvocation.status, "success", JSON.stringify(testInvocation));
  const testSession = testInvocation.output.body;
  assert.equal(testSession.status, "pending");
  assert.match(testSession.uploadUrl, /environment=test$/);
  await invoke({ action: "getUpload", uploadId: testSession.uploadId }, 404);
  const cancelDebug = (await debug({ body: { action: "cancelUpload", uploadId: testSession.uploadId } })).invocation;
  assert.equal(cancelDebug.status, "success", JSON.stringify(cancelDebug));
  assert.equal(cancelDebug.output.body.deleted, true);

  const pending = await invoke({ action: "createUpload", ...fields }, 201);
  assert.match(pending.uploadUrl, /environment=production$/);
  assert.notEqual(pending.uploadId, testSession.uploadId);
  assert.equal((await invoke({ action: "createUpload", ...fields })).uploadId, pending.uploadId);
  await invoke({ action: "createUpload", ...fields, name: "conflict.bin" }, 409);
  await invoke({ action: "completeUpload", uploadId: pending.uploadId }, 409);
  await invoke({ action: "getUpload", uploadId: pending.uploadId }, 404, "other-upload");
  await invoke({ action: "cancelUpload", uploadId: pending.uploadId }, 404, "other-upload");
  assert.equal((await invoke({ action: "getUpload", uploadId: pending.uploadId })).status, "pending");
  assert.equal((await invoke({ action: "cancelUpload", uploadId: pending.uploadId })).deleted, true);
  assert.equal((await invoke({ action: "getUpload", uploadId: pending.uploadId })).status, "deleted");
  await invoke({ action: "createUpload", name: "oversize.bin", size: 10_485_761, requestId: randomUUID() }, 413);

  const bytes = randomBytes(512 * 1024 + 17);
  const file = new File([bytes], "sdk-stream.bin", { type: "application/octet-stream" });
  const requestId = randomUUID(); const stages = []; const sessions = [];
  let putCount = 0;
  const sdk = client(async (input, init) => { if (init?.method === "PUT") putCount++; return fetch(input, init); });
  const uploaded = await sdk.uploadFile(file, { requestId, onStage: stage => stages.push(stage), onSession: session => sessions.push(session) });
  assert.equal(uploaded.file.status, "ready");
  assert.equal(uploaded.file.size, bytes.length);
  assert.ok(uploaded.record);
  assert.equal(putCount, 1);
  assert.ok(stages.includes("uploading"));
  assert.ok(stages.includes("ready"));
  const session = sessions[0];
  assert.equal((await sdk.getUpload(session.uploadId)).file.id, uploaded.file.id);
  const replay = await sdk.uploadFile(file, { requestId });
  assert.equal(replay.file.id, uploaded.file.id);
  assert.equal(replay.record.revision, uploaded.record.revision);
  assert.equal(putCount, 1, "A ready replay must not send the file bytes twice");
  const downloaded = await call(uploaded.file.downloadPath);
  assert.equal(downloaded.status, 200);
  assert.equal(digest(Buffer.from(await downloaded.arrayBuffer())), digest(bytes));
  const storage = await data(`/api/functions/${fn.id}/storage/item?environment=production&key=${encodeURIComponent("file:" + uploaded.file.id)}`);
  assert.equal(storage.item.value.fileId, uploaded.file.id);
  await assert.rejects(sdk.cancelUpload(session.uploadId), error => error.code === "FILE_CONFLICT");
  assert.equal((await call(uploaded.file.downloadPath)).status, 200);

  let droppedPut = false; let lostPutCount = 0;
  const lossy = client(async (input, init) => {
    const response = await fetch(input, init);
    if (init?.method === "PUT") {
      lostPutCount++;
      if (!droppedPut) { droppedPut = true; await response.arrayBuffer(); throw new TypeError("Simulated lost PUT response"); }
    }
    return response;
  });
  const recovered = await lossy.uploadFile(new File(["recovered"], "lost-response.txt"), { requestId: randomUUID() });
  assert.equal(recovered.file.status, "ready");
  assert.equal(lostPutCount, 1);

  const stableRequestId = randomUUID(); let droppedInit = false;
  const lostInit = client(async (input, init) => {
    const response = await fetch(input, init);
    if (init?.method === "POST" && JSON.parse(init.body).action === "createUpload" && !droppedInit) {
      droppedInit = true; await response.arrayBuffer(); throw new TypeError("Simulated lost initialization response");
    }
    return response;
  });
  const retainedFile = new File(["stable"], "stable-id.txt");
  await assert.rejects(lostInit.uploadFile(retainedFile, { requestId: stableRequestId }), error => error.requestId === stableRequestId && error.recoverable);
  const afterLostInit = await sdk.uploadFile(retainedFile, { requestId: stableRequestId });
  assert.equal(afterLostInit.file.status, "ready");
  const listing = await data(`/api/functions/${fn.id}/files?environment=production`);
  assert.equal(listing.stats.count, 3);
  assert.equal(listing.stats.pendingCount, 0);

  const html = await call("/examples/function-upload.html");
  assert.equal(html.status, 200);
  assert.match(await html.text(), /cloudfn|CloudFn/);
  const module = await call("/cloudfn-upload.js");
  assert.equal(module.status, 200);
  assert.match(module.headers.get("content-type"), /javascript/);

  await stop(); await start(false);
  const disabled = await invoke({ action: "createUpload", name: "disabled.txt", size: 1, requestId: randomUUID() }, 503);
  assert.equal(disabled.error.code, "FILE_UPLOADS_DISABLED");
  assert.equal((await sdk.getUpload(session.uploadId)).file.id, uploaded.file.id);
  assert.equal((await sdk.completeUpload(session.uploadId)).file.id, uploaded.file.id);
  assert.equal((await call(uploaded.file.downloadPath)).status, 200);
  console.log("Function upload HTTP passed: published and debug QuickJS session APIs, scope isolation, idempotent SDK upload over 64KiB, exact-byte storage, business reference completion, lost PUT/init response recovery, authenticated demo assets and read/complete after uploads disabled.");
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
