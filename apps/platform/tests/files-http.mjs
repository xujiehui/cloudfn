import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Real HTTP -> independent SQLite worker -> file service/local object store,
// plus real QuickJS execution workers. All data lives in an isolated temp tree.
const socket = createServer();
await new Promise((yes, no) => { socket.once("error", no); socket.listen(0, "127.0.0.1", yes); });
const port = socket.address().port;
await new Promise(yes => socket.close(yes));
const root = await mkdtemp(join(tmpdir(), "cloudfn-files-http-"));
const token = randomBytes(32).toString("hex");
const origin = `http://127.0.0.1:${port}`;
const hash = value => createHash("sha256").update(value).digest("hex");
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
    const timer = setTimeout(() => no(new Error("File HTTP server readiness timeout: " + diagnostic)), 15_000);
    child.stderr.on("data", data => { diagnostic = (diagnostic + String(data)).slice(-5000); });
    child.stdout.on("data", data => { if (String(data).includes("is listening")) { clearTimeout(timer); yes(); } });
    child.once("exit", code => { clearTimeout(timer); no(new Error(`File HTTP server exited (${code}): ${diagnostic}`)); });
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
async function call(path, { method = "GET", json, bytes, auth = true, headers = {}, chunked = false } = {}) {
  const init = { method, redirect: "manual", headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}),
    ...(json !== undefined ? { "content-type": "application/json" } : bytes ? { "content-type": "application/octet-stream" } : {}), ...headers } };
  if (json !== undefined) init.body = JSON.stringify(json);
  if (bytes) {
    if (chunked) {
      let offset = 0;
      init.body = new ReadableStream({ pull(controller) {
        if (offset >= bytes.length) { controller.close(); return; }
        const end = Math.min(offset + 32_768, bytes.length);
        controller.enqueue(bytes.subarray(offset, end)); offset = end;
      } });
      init.duplex = "half";
    } else init.body = bytes;
  }
  return fetch(origin + path, init);
}
async function data(path, options, expected = 200) {
  const result = await call(path, options);
  const body = await result.json();
  assert.equal(result.status, expected, JSON.stringify(body));
  return body;
}
const envQuery = (path, environment = "test") => path + "?environment=" + environment;

try {
  await start();
  assert.equal((await data("/api/health", { auth: false })).version, "0.7.0");
  const fn = (await data("/api/functions", { method: "POST", json: { name: "files-check", template: "blank" } }, 201)).function;
  const other = (await data("/api/functions", { method: "POST", json: { name: "other-files", template: "blank" } }, 201)).function;
  const base = `/api/functions/${fn.id}/files`;
  assert.equal((await data("/api/functions")).runtime.files.enabled, true);
  assert.equal((await call(envQuery(base), { auth: false })).status, 401);
  assert.equal((await call(base)).status, 400);

  const content = randomBytes(512 * 1024 + 37);
  const request = { name: "large.bin", size: content.length, contentType: "application/octet-stream", requestId: randomUUID() };
  const session = await data(envQuery(`${base}/uploads`), { method: "POST", json: request }, 201);
  const replay = await data(envQuery(`${base}/uploads`), { method: "POST", json: request });
  assert.equal(replay.uploadId, session.uploadId);
  assert.equal(replay.fileId, session.fileId);
  assert.equal((await call(envQuery(`${base}/uploads`), { method: "POST", json: { ...request, name: "different.bin" } })).status, 409);
  const uploadedResponse = await call(session.uploadUrl, { method: "PUT", bytes: content, chunked: true });
  const uploaded = await uploadedResponse.json();
  assert.ok([200, 201].includes(uploadedResponse.status), JSON.stringify(uploaded));
  let file = uploaded.file;
  assert.equal(file.id, session.fileId);
  assert.equal(file.status, "ready");
  assert.equal(file.size, content.length);
  assert.ok(!JSON.stringify(file).includes("objectKey"));
  const byteReplay = await data(session.uploadUrl, { method: "PUT", bytes: content });
  assert.equal(byteReplay.file.id, file.id);
  const download = await call(file.downloadPath);
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition"), /attachment/);
  assert.equal(download.headers.get("cache-control"), "private, no-store");
  assert.equal(download.headers.get("x-content-type-options"), "nosniff");
  assert.equal(hash(Buffer.from(await download.arrayBuffer())), hash(content));
  const head = await call(file.downloadPath, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get("content-length")), content.length);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal((await call(envQuery(`${base}/${file.id}`, "production"))).status, 404);
  assert.equal((await call(envQuery(`/api/functions/${other.id}/files/${file.id}`))).status, 404);

  let listing = await data(envQuery(base) + "&prefix=large&limit=1");
  assert.equal(listing.items.length, 1);
  assert.equal(listing.items[0].id, file.id);
  assert.equal(listing.stats.totalBytes, content.length);
  assert.equal(listing.stats.reservedBytes, 0);
  const originalRevision = file.revision;
  file = (await data(envQuery(`${base}/${file.id}`), { method: "PATCH", json: { name: "renamed.bin", revision: originalRevision } })).file;
  assert.equal(file.name, "renamed.bin");
  assert.notEqual(file.revision, originalRevision);
  assert.equal((await call(envQuery(`${base}/${file.id}`), { method: "PATCH", json: { name: "stale.bin", revision: originalRevision } })).status, 409);
  assert.equal((await call(envQuery(`${base}/${file.id}`), { method: "DELETE", json: { revision: originalRevision } })).status, 409);

  const code = `export async function handler(event, context) {
    const file = await context.files.get(event.fileId ?? event.query?.id);
    const page = await context.files.list({ limit: 10 });
    return { environment: context.environment, file, items: page.items };
  }`;
  const debug = await data(`/api/functions/${fn.id}/test`, { method: "POST", json: { code, event: { fileId: file.id } } });
  assert.equal(debug.invocation.status, "success", JSON.stringify(debug));
  assert.equal(debug.invocation.output.environment, "test");
  assert.equal(debug.invocation.output.file.id, file.id);
  await data(`/api/functions/${fn.id}/publish`, { method: "POST", json: { code } }, 201);
  const liveBefore = await data(`/f/files-check?id=${file.id}`);
  assert.equal(liveBefore.environment, "production");
  assert.equal(liveBefore.file, null);
  assert.equal(liveBefore.items.length, 0);

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOioAAAAASUVORK5CYII=", "base64");
  const imageSession = await data(envQuery(`${base}/uploads`, "production"), { method: "POST", json: { name: "pixel.png", size: png.length, contentType: "image/png", requestId: randomUUID() } }, 201);
  const imageResponse = await call(imageSession.uploadUrl, { method: "PUT", bytes: png });
  const imageBody = await imageResponse.json();
  assert.ok([200, 201].includes(imageResponse.status), JSON.stringify(imageBody));
  const image = imageBody.file;
  assert.equal(image.contentType, "image/png");
  const preview = await call(image.downloadPath);
  assert.equal(preview.headers.get("content-type"), "image/png");
  assert.match(preview.headers.get("content-disposition"), /inline/);
  assert.equal(hash(Buffer.from(await preview.arrayBuffer())), hash(png));
  assert.equal((await data(`/f/files-check?id=${image.id}`)).file.id, image.id);

  const canceled = await data(envQuery(`${base}/uploads`), { method: "POST", json: { name: "cancel.bin", size: 10, contentType: "application/octet-stream", requestId: randomUUID() } }, 201);
  const cancellation = await call(envQuery(`${base}/uploads/${canceled.uploadId}`), { method: "DELETE" });
  assert.ok([200, 202, 204].includes(cancellation.status));
  assert.equal((await call(envQuery(`${base}/${canceled.fileId}`))).status, 404);
  assert.equal((await call(envQuery(`${base}/uploads`), { method: "POST", json: { name: "huge.bin", size: 10_485_761, contentType: "application/octet-stream", requestId: randomUUID() } })).status, 413);
  assert.equal((await call(envQuery(`${base}/uploads`), { method: "POST", json: { name: "bad\r\nname.bin", size: 1, contentType: "application/octet-stream", requestId: randomUUID() } })).status, 400);
  const invalidImage = await data(envQuery(`${base}/uploads`), { method: "POST", json: { name: "invalid.png", size: content.length, contentType: "image/png", requestId: randomUUID() } }, 201);
  const invalidImageResponse = await call(invalidImage.uploadUrl, { method: "PUT", bytes: content, chunked: true });
  assert.equal(invalidImageResponse.status, 415);
  await invalidImageResponse.arrayBuffer();
  const blocked = await call(`/api/functions/${fn.id}`, { method: "DELETE" });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error.code, "FILES_NOT_EMPTY");
  const exported = await data(envQuery(`${base}/export`));
  assert.ok(JSON.stringify(exported).includes(file.id));

  await stop();
  await start(false);
  const afterRestart = (await data(envQuery(`${base}/${file.id}`))).file;
  assert.equal(afterRestart.revision, file.revision);
  assert.equal(hash(Buffer.from(await (await call(afterRestart.downloadPath)).arrayBuffer())), hash(content));
  assert.equal((await data(`/f/files-check?id=${image.id}`)).file.id, image.id);
  const disabled = await call(envQuery(`${base}/uploads`), { method: "POST", json: { name: "disabled.bin", size: 1, contentType: "application/octet-stream", requestId: randomUUID() } });
  assert.ok(disabled.status >= 400);
  assert.equal((await data("/api/functions")).runtime.files.uploadsEnabled, false);
  for (const [entry, environment] of [[afterRestart, "test"], [image, "production"]]) {
    const deleted = await call(envQuery(`${base}/${entry.id}`, environment), { method: "DELETE", json: { revision: entry.revision } });
    assert.ok([200, 202, 204].includes(deleted.status));
    await data(envQuery(`${base}/reconcile`, environment), { method: "POST", json: { limit: 10 } });
    assert.equal((await call(entry.downloadPath)).status, 404);
  }
  listing = await data(envQuery(base));
  assert.equal(listing.account.totalBytes, 0);
  assert.equal(listing.account.reservedBytes, 0);
  await data(`/api/functions/${fn.id}`, { method: "DELETE" });
  console.log("File HTTP smoke passed: streamed 512KiB+ upload without Content-Length, idempotency, exact-byte download/HEAD, metadata CAS, scoped QuickJS files RPC, PNG preview, cancel/quota/deletion guard, restart persistence, upload-disable compatibility, export and cleanup.");
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
