import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, stat, symlink, readdir, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { Worker } from "node:worker_threads";
import type { SqlDatabase, SqlValue } from "../lib/database";
import type { FileObjectStore, FileObjectInfo, FilePutOptions, StoredFileObject } from "../lib/file-store";
import { FileError, FILE_LIMITS, type FileScope } from "../lib/file-types";
import { initializeUpload, uploadBytes, cancelUpload, getUpload, fileStats, getFileRow, createFileReader, listFiles, reconcileFiles, deleteFile, renameFile } from "../lib/file-service";
import { handleFileRequest } from "../lib/file-http";
import { createLocalFileStore } from "../deploy/local-file-store";
import { openDatabase, migrate, sqliteAdapter } from "../deploy/sqlite";

const scope: FileScope = { ownerId: "alice", functionId: "alice-one", environment: "test" };
const stream = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } });
const deferred = <T = void>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };
class MemoryStore implements FileObjectStore {
  readonly kind = "test" as const;
  readonly objects = new Map<string, { bytes: Uint8Array; sealed: boolean }>();
  beforeCommit?: () => Promise<void>;
  afterCommit?: () => Promise<void>;
  async putNew(key: string, body: ReadableStream<Uint8Array>, options: FilePutOptions): Promise<FileObjectInfo> {
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    assert.equal(bytes.byteLength, options.size);
    await this.beforeCommit?.();
    if (this.objects.has(key)) throw new FileError(409, "FILE_CONFLICT", "exists");
    this.objects.set(key, { bytes, sealed: false });
    await this.afterCommit?.();
    return { size: bytes.length, etag: "memory" };
  }
  async head(key: string): Promise<FileObjectInfo | null> { const v = this.objects.get(key); return v ? { size: v.bytes.length, etag: "memory", ...(v.sealed ? { sealed: true } : {}) } : null; }
  async get(key: string): Promise<StoredFileObject | null> { const v = this.objects.get(key); return v && !v.sealed ? { size: v.bytes.length, etag: "memory", body: stream(v.bytes) } : null; }
  async delete(key: string) { this.objects.delete(key); }
  async seal(key: string) { if (!this.objects.has(key)) this.objects.set(key, { bytes: new Uint8Array(), sealed: true }); return (await this.head(key))!; }
}
function fixture(filename = ":memory:") {
  const sqlite = openDatabase(filename);
  migrate(sqlite, resolve("drizzle"));
  for (const [id, owner] of [["alice-one", "alice"], ["alice-two", "alice"], ["bob-one", "bob"]]) {
    sqlite.prepare("INSERT INTO functions(id,owner_id,name,draft_code,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run(id, owner, id, "export function handler(){return null}", new Date().toISOString(), new Date().toISOString());
  }
  const db = sqliteAdapter(sqlite);
  const store = new MemoryStore();
  const init = (extra: Record<string, unknown> = {}, s = scope) => initializeUpload(db, s, { name: "document.txt", size: 5, contentType: "text/plain", requestId: crypto.randomUUID(), ...extra });
  const call = async (tail = "", method = "GET", body?: unknown, s = scope) => {
    const query = tail.includes("?") ? "&" : "?";
    const url = `https://files.test/api/functions/${s.functionId}/files${tail}${query}environment=${s.environment}`;
    const response = await handleFileRequest(new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }), { db, store, ownerId: s.ownerId });
    assert.ok(response);
    return { status: response.status, body: (method === "HEAD" ? null : await response.json()) as any, headers: response.headers };
  };
  return { sqlite, db, store, init, call };
}
async function rejects(pending: Promise<unknown>, code: string) { await assert.rejects(pending, (e: unknown) => e instanceof FileError && e.code === code); }

test("file lifecycle returns scoped metadata, private bytes, HEAD, CAS rename and conditional deletion", async () => {
  const f = fixture();
  try {
    const session = await f.init({ name: "文档.txt" });
    assert.equal(session.status, "pending");
    assert.equal((await fileStats(f.db, scope)).reservedBytes, 5);
    const saved = await uploadBytes(f.db, f.store, scope, session.uploadId, stream(new TextEncoder().encode("hello")));
    assert.equal(saved.file.status, "ready");
    assert.equal(saved.file.contentType, "application/octet-stream");
    const page = await f.call();
    assert.equal(page.body.items[0].id, session.fileId);
    assert.equal(page.body.stats.totalBytes, 5);
    assert.equal(page.body.stats.reservedBytes, 0);
    const download = await handleFileRequest(new Request(`https://files.test${saved.file.downloadPath}`), { db: f.db, store: f.store, ownerId: "alice" });
    assert.equal(await download!.text(), "hello");
    assert.equal(download!.headers.get("cache-control"), "private, no-store");
    assert.match(download!.headers.get("content-disposition")!, /^attachment;/);
    const head = await handleFileRequest(new Request(`https://files.test${saved.file.downloadPath}`, { method: "HEAD" }), { db: f.db, store: f.store, ownerId: "alice" });
    assert.equal(head!.headers.get("content-length"), "5");
    assert.equal((await head!.arrayBuffer()).byteLength, 0);
    const renamed = await renameFile(f.db, scope, session.fileId, "e\u0301.txt", saved.file.revision);
    assert.equal(renamed.name, "é.txt");
    await rejects(renameFile(f.db, scope, session.fileId, "stale", saved.file.revision), "FILE_CONFLICT");
    await rejects(deleteFile(f.db, f.store, scope, session.fileId, saved.file.revision), "FILE_CONFLICT");
    assert.deepEqual(await deleteFile(f.db, f.store, scope, session.fileId, renamed.revision), { deleted: true, pending: false });
    assert.equal(await getFileRow(f.db, scope, session.fileId), null);
    assert.equal((await getUpload(f.db, scope, session.uploadId)).status, "deleted");
    assert.equal((await fileStats(f.db, scope)).count, 0);
  } finally { f.sqlite.close(); }
});

test("initialization is idempotent and reserves account-wide active upload slots atomically", async () => {
  const f = fixture();
  try {
    const requestId = crypto.randomUUID();
    const both = await Promise.all([f.init({ requestId }), f.init({ requestId })]);
    assert.equal(both[0].fileId, both[1].fileId);
    assert.equal((await fileStats(f.db, { ownerId: "alice" })).count, 1);
    await rejects(f.init({ requestId, size: 6 }), "IDEMPOTENCY_CONFLICT");
    const second = await f.init({}, { ...scope, functionId: "alice-two", environment: "production" });
    await rejects(f.init(), "FILE_RATE_LIMIT");
    assert.deepEqual(await cancelUpload(f.db, f.store, scope, both[0].uploadId), { deleted: true, pending: false });
    assert.equal((await f.init()).status, "pending");
    assert.equal(second.status, "pending");
  } finally { f.sqlite.close(); }
});

test("all management routes require identity, function ownership and explicit matching environment", async () => {
  const f = fixture();
  try {
    const session = await f.init();
    await uploadBytes(f.db, f.store, scope, session.uploadId, stream(new TextEncoder().encode("hello")));
    for (const different of [{ ...scope, ownerId: "bob" }, { ...scope, functionId: "alice-two" }, { ...scope, environment: "production" as const }]) {
      assert.equal((await f.call(`/${session.fileId}`, "GET", undefined, different)).status, 404);
      assert.equal((await f.call(`/${session.fileId}/content`, "HEAD", undefined, different)).status, 404);
      assert.equal((await f.call(`/uploads/${session.uploadId}`, "GET", undefined, different)).status, 404);
    }
    const bare = await handleFileRequest(new Request("https://files.test/api/functions/alice-one/files"), { db: f.db, store: f.store, ownerId: "alice" });
    assert.equal(bare!.status, 400);
    const denied = await handleFileRequest(new Request("https://files.test/api/functions/alice-one/files?environment=test"), { db: f.db, store: f.store, ownerId: "" });
    assert.equal(denied!.status, 401);
  } finally { f.sqlite.close(); }
});

test("read-only file capability is scope-bound, validates requests, closes and budgets calls", async () => {
  const f = fixture();
  try {
    const session = await f.init();
    assert.equal(await createFileReader(f.db, scope).dispatch({ op: "get", fileId: session.fileId }), null);
    await uploadBytes(f.db, f.store, scope, session.uploadId, stream(new TextEncoder().encode("hello")));
    const mutable = { ...scope };
    const reader = createFileReader(f.db, mutable);
    mutable.environment = "production";
    assert.equal((await reader.dispatch({ op: "get", fileId: session.fileId }) as { id: string }).id, session.fileId);
    assert.equal(await createFileReader(f.db, { ...scope, environment: "production" }).dispatch({ op: "get", fileId: session.fileId }), null);
    await rejects(reader.dispatch({ op: "get", fileId: session.fileId, ownerId: "bob" } as never), "FILE_INVALID_REQUEST");
    reader.close();
    await rejects(reader.dispatch({ op: "list" }), "FILE_CLOSED");
    const bounded = createFileReader(f.db, scope);
    for (let i = 0; i < 20; i++) await bounded.dispatch({ op: "list" });
    await rejects(bounded.dispatch({ op: "list" }), "FILE_OPERATION_LIMIT");
  } finally { f.sqlite.close(); }
});

test("invalid sizes/types never become ready and release reservations; empty attachments are valid", async () => {
  const f = fixture();
  try {
    await rejects(f.init({ size: FILE_LIMITS.fileBytes + 1 }), "FILE_TOO_LARGE");
    for (const name of ["../file", "a/b", "a\\b", "x\n.txt", "雪".repeat(100)]) await rejects(f.init({ name }), "FILE_INVALID_REQUEST");
    for (const bytes of [new Uint8Array(3), new Uint8Array(7)]) {
      const session = await f.init();
      await rejects(uploadBytes(f.db, f.store, scope, session.uploadId, stream(bytes)), "FILE_SIZE_MISMATCH");
      assert.equal((await fileStats(f.db, scope)).count, 0);
    }
    const fake = await f.init({ contentType: "image/png" });
    await rejects(uploadBytes(f.db, f.store, scope, fake.uploadId, stream(new TextEncoder().encode("hello"))), "FILE_TYPE_MISMATCH");
    const empty = await f.init({ size: 0 });
    assert.equal((await uploadBytes(f.db, f.store, scope, empty.uploadId, stream(new Uint8Array()))).file.size, 0);
  } finally { f.sqlite.close(); }
});

test("literal prefix pagination is bounded and cursors are tied to scope and filter", async () => {
  const f = fixture();
  try {
    for (const name of ["a%_1", "a%_2", "ax_3"]) {
      const session = await f.init({ name });
      await uploadBytes(f.db, f.store, scope, session.uploadId, stream(new TextEncoder().encode("hello")));
    }
    const first = await listFiles(f.db, scope, { prefix: "a%_", limit: 1 });
    assert.equal(first.items.length, 1); assert.ok(first.nextCursor);
    const second = await listFiles(f.db, scope, { prefix: "a%_", limit: 1, cursor: first.nextCursor });
    assert.equal(second.items.length, 1); assert.notEqual(first.items[0].id, second.items[0].id); assert.equal(second.nextCursor, null);
    await rejects(listFiles(f.db, scope, { prefix: "a", cursor: first.nextCursor }), "FILE_INVALID_CURSOR");
    await rejects(listFiles(f.db, { ...scope, environment: "production" }, { prefix: "a%_", cursor: first.nextCursor }), "FILE_INVALID_CURSOR");
    await rejects(listFiles(f.db, scope, { limit: 51 }), "FILE_INVALID_REQUEST");
  } finally { f.sqlite.close(); }
});

test("cancel installs a persistent guard that defeats a late upload and frees quota", async () => {
  const f = fixture();
  try {
    const entered = deferred(), release = deferred();
    f.store.beforeCommit = async () => { entered.resolve(); await release.promise; };
    const session = await f.init();
    const pending = uploadBytes(f.db, f.store, scope, session.uploadId, stream(new TextEncoder().encode("hello")));
    void pending.catch(() => {});
    await entered.promise;
    const row = (await getFileRow(f.db, scope, session.fileId))!;
    assert.deepEqual(await cancelUpload(f.db, f.store, scope, session.uploadId), { deleted: true, pending: false });
    assert.equal((await f.store.head(row.objectKey))!.sealed, true);
    release.resolve();
    await rejects(pending, "FILE_CONFLICT");
    assert.equal((await fileStats(f.db, scope)).count, 0);
    assert.equal((await getUpload(f.db, scope, session.uploadId)).status, "deleted");
    assert.equal(f.sqlite.prepare("SELECT fenced FROM file_operations WHERE id=?").get(session.uploadId)!.fenced, 1);
    await reconcileFiles(f.db, f.store, { ownerId: "alice", limit: 20 });
    assert.equal((await f.store.head(row.objectKey))!.sealed, true);
  } finally { f.sqlite.close(); }
});

test("a committed upload winning cancellation is deleted and cannot be revived by its late response", async () => {
  const f = fixture();
  try {
    const entered = deferred(), release = deferred();
    f.store.afterCommit = async () => { entered.resolve(); await release.promise; };
    const session = await f.init();
    const pending = uploadBytes(f.db, f.store, scope, session.uploadId, stream(new TextEncoder().encode("hello")));
    void pending.catch(() => {});
    await entered.promise;
    const row = (await getFileRow(f.db, scope, session.fileId))!;
    await cancelUpload(f.db, f.store, scope, session.uploadId);
    assert.equal(await f.store.head(row.objectKey), null);
    release.resolve();
    await rejects(pending, "UPLOAD_CANCELLED");
    assert.equal((await fileStats(f.db, scope)).count, 0);
    assert.equal((await getUpload(f.db, scope, session.uploadId)).status, "deleted");
  } finally { f.sqlite.close(); }
});

test("concurrent cleaners retain the same guard without double quota release", async () => {
  const f = fixture();
  try {
    const session = await f.init();
    f.sqlite.prepare("UPDATE file_objects SET status='deleting',writer_done=0,cancel_requested=1 WHERE id=?").run(session.fileId);
    const row = (await getFileRow(f.db, scope, session.fileId))!;
    await Promise.all([1, 2, 3].map(() => reconcileFiles(f.db, f.store, { ...scope, limit: 10 })));
    assert.equal((await f.store.head(row.objectKey))!.sealed, true);
    assert.equal((await fileStats(f.db, scope)).count, 0);
    assert.equal(f.sqlite.prepare("SELECT fenced FROM file_operations WHERE id=?").get(session.uploadId)!.fenced, 1);
  } finally { f.sqlite.close(); }
});

test("an expired snapshot cannot cancel an upload whose pending claim has already renewed its lease", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-01T00:00:00.000Z") });
  const f = fixture();
  const claimStarted = deferred(), allowClaim = deferred(), commitStarted = deferred(), allowCommit = deferred();
  let uploading: Promise<Awaited<ReturnType<typeof uploadBytes>>> | undefined;
  try {
    const session = await f.init();
    const expiry = new Date(session.expiresAt).getTime();
    t.mock.timers.setTime(expiry - 1);
    const delayedClaim: SqlDatabase = { ...f.db, async first<T>(sql: string, params?: SqlValue[]) {
      if (sql.startsWith("UPDATE file_objects SET status='uploading'")) {
        claimStarted.resolve();
        await allowClaim.promise;
      }
      return f.db.first<T>(sql, params);
    } };
    f.store.beforeCommit = async () => { commitStarted.resolve(); await allowCommit.promise; };
    uploading = uploadBytes(delayedClaim, f.store, scope, session.uploadId, stream(new TextEncoder().encode("hello")));
    void uploading.catch(() => {});
    await claimStarted.promise;
    // The cleaner captures an expired pending row while an earlier, valid
    // upload claim is still waiting for its database response.
    t.mock.timers.setTime(expiry + 1);
    const staleCleaner: SqlDatabase = { ...f.db, async all<T>(sql: string, params?: SqlValue[]) {
      const snapshot = await f.db.all<T>(sql, params);
      allowClaim.resolve();
      await commitStarted.promise;
      return snapshot;
    } };
    const result = await reconcileFiles(staleCleaner, f.store, { ...scope, limit: 1 });
    assert.equal(result.deleted, 0);
    assert.equal(result.fenced, 0);
    assert.equal(result.pending, 1);
    const active = (await getFileRow(f.db, scope, session.fileId))!;
    assert.equal(active.status, "uploading");
    assert.equal(active.cancelRequested, 0);
    assert.ok(new Date(active.expiresAt).getTime() > Date.now());
    assert.equal((await fileStats(f.db, scope)).reservedBytes, 5);
    allowCommit.resolve();
    assert.equal((await uploading).file.status, "ready");
  } finally {
    allowClaim.resolve(); allowCommit.resolve();
    await uploading?.catch(() => {});
    f.sqlite.close();
  }
});

test("provider response loss recovers an already committed object using bounded validation", async () => {
  const f = fixture();
  try {
    f.store.afterCommit = async () => { throw new Error("secret-provider-timeout"); };
    const session = await f.init();
    await rejects(uploadBytes(f.db, f.store, scope, session.uploadId, stream(new TextEncoder().encode("hello"))), "FILE_STORAGE_UNAVAILABLE");
    const restored = await getUpload(f.db, scope, session.uploadId);
    assert.equal(restored.status, "ready");
    assert.equal(restored.file!.size, 5);
    assert.equal((await fileStats(f.db, scope)).reservedBytes, 0);
  } finally { f.sqlite.close(); }
});

test("a definite size validation failure is never recovered even when the provider has already committed", async () => {
  const f = fixture();
  try {
    f.store.afterCommit = async () => { throw new FileError(413, "FILE_SIZE_MISMATCH", "extra trailing bytes"); };
    const session = await f.init();
    await rejects(uploadBytes(f.db, f.store, scope, session.uploadId, stream(new TextEncoder().encode("hello"))), "FILE_SIZE_MISMATCH");
    assert.equal((await getUpload(f.db, scope, session.uploadId)).status, "deleted");
    assert.equal((await fileStats(f.db, scope)).count, 0);
    assert.equal(await createFileReader(f.db, scope).dispatch({ op: "get", fileId: session.fileId }), null);
    assert.equal(f.store.objects.size, 0);
  } finally { f.sqlite.close(); }
});

test("missing ready content remains visible for repair rather than silently erasing metadata", async () => {
  const f = fixture();
  try {
    const session = await f.init();
    const saved = await uploadBytes(f.db, f.store, scope, session.uploadId, stream(new TextEncoder().encode("hello")));
    const row = (await getFileRow(f.db, scope, session.fileId))!;
    await f.store.delete(row.objectKey);
    assert.equal((await f.call(`/${session.fileId}/content`)).status, 503);
    await reconcileFiles(f.db, f.store, { ...scope, limit: 10 });
    const missing = (await getFileRow(f.db, scope, session.fileId))!;
    assert.equal(missing.status, "reconciling");
    assert.equal((await fileStats(f.db, scope)).reservedBytes, 5);
    await deleteFile(f.db, f.store, scope, session.fileId, missing.revision);
    assert.equal((await fileStats(f.db, scope)).count, 0);
    assert.ok(saved.file.id);
  } finally { f.sqlite.close(); }
});

test("database guards protect function deletion, ownership and immutable upload scope", async () => {
  const f = fixture();
  try {
    const session = await f.init();
    assert.throws(() => f.sqlite.prepare("DELETE FROM functions WHERE id='alice-one'").run(), /FOREIGN KEY/);
    assert.throws(() => f.sqlite.prepare("UPDATE functions SET owner_id='bob' WHERE id='alice-one'").run(), /FILE_IMMUTABLE_NAMESPACE/);
    assert.throws(() => f.sqlite.prepare("UPDATE file_objects SET environment='production' WHERE id=?").run(session.fileId), /FILE_IMMUTABLE_NAMESPACE/);
    await cancelUpload(f.db, f.store, scope, session.uploadId);
    f.sqlite.prepare("DELETE FROM functions WHERE id='alice-one'").run();
  } finally { f.sqlite.close(); }
});

test("SQL quota reservation remains atomic across independent SQLite writers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cloudfn-files-quota-"));
  const path = join(directory, "db.sqlite");
  const f = fixture(path);
  try {
    const source = `const {parentPort,workerData}=require('node:worker_threads'); const {DatabaseSync}=require('node:sqlite'); const {randomUUID}=require('node:crypto');
      const db=new DatabaseSync(workerData.path); db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON'); let ok=0,quota=0;
      const put=db.prepare("INSERT INTO file_objects(id,owner_id,function_id,environment,object_key,attempt_id,upload_id,name,declared_type,expected_bytes,size,charged_bytes,status,revision,writer_done,cancel_requested,expires_at,created_at,updated_at) VALUES(?,'alice','alice-one','test',?,?,?,'q','application/octet-stream',?,?,?,'ready',?,1,0,'2099','2026','2026')");
      for(let n=0;n<workerData.count;n++){const id=randomUUID(); try{put.run(id,'objects/'+id,id,'upload_'+id,workerData.size,workerData.size,workerData.size,randomUUID());ok++;}catch(e){if(String(e.message).includes('FILE_QUOTA_EXCEEDED'))quota++;else throw e;}}
      db.close(); parentPort.postMessage({ok,quota});`;
    const compete = (size: number, count: number) => Promise.all([0, 1, 2, 3].map(() => new Promise<{ ok: number; quota: number }>((yes, no) => {
      const worker = new Worker(source, { eval: true, workerData: { path, size, count }, execArgv: [] });
      worker.once("message", yes); worker.once("error", no);
    })));
    const workers = await compete(FILE_LIMITS.fileBytes, 40);
    assert.equal(workers.reduce((n, x) => n + x.ok, 0), 102);
    assert.equal(workers.reduce((n, x) => n + x.quota, 0), 58);
    assert.equal((await fileStats(f.db, scope)).totalBytes, 102 * FILE_LIMITS.fileBytes);
    f.sqlite.exec("DELETE FROM file_objects");
    const countWriters = await compete(0, 300);
    assert.equal(countWriters.reduce((n, x) => n + x.ok, 0), 1000);
    assert.equal(countWriters.reduce((n, x) => n + x.quota, 0), 200);
  } finally { f.sqlite.close(); await rm(directory, { recursive: true, force: true }); }
});

test("private local adapter streams data, rejects overwrite/path escape and persists write guards", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cloudfn-files-local-"));
  try {
    const store = await createLocalFileStore(directory);
    const bytes = new Uint8Array(512 * 1024 + 3).fill(73);
    const key = "objects/owner/function/test/file/attempt";
    await store.putNew(key, stream(bytes), { size: bytes.length, contentType: "application/octet-stream" });
    assert.deepEqual(new Uint8Array(await new Response((await store.get(key))!.body).arrayBuffer()), bytes);
    await rejects(store.putNew(key, stream(new Uint8Array(1)), { size: 1, contentType: "application/octet-stream" }), "FILE_CONFLICT");
    assert.equal((await stat(join(directory, key))).mode & 0o777, 0o600);
    const sealed = "objects/owner/function/test/canceled/attempt";
    assert.equal((await store.seal(sealed)).sealed, true);
    assert.equal((await stat(join(directory, sealed))).mode & 0o777, 0o400);
    await rejects(store.putNew(sealed, stream(bytes), { size: bytes.length, contentType: "application/octet-stream" }), "FILE_CONFLICT");
    assert.equal(await store.get(sealed), null);
    const reopened = await createLocalFileStore(directory);
    assert.equal((await reopened.head(sealed))!.sealed, true);
    await rejects(store.head("objects/../outside"), "FILE_STORAGE_UNAVAILABLE");
    await symlink(tmpdir(), join(directory, "objects", "escape"));
    await rejects(store.head("objects/escape/secret"), "FILE_STORAGE_UNAVAILABLE");
    const leaves = await readdir(join(directory, "objects/owner/function/test/canceled"));
    assert.deepEqual(leaves, ["attempt"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("expiry reconciliation fences interrupted local uploads and removes crash-left temporary files", async () => {
  const f = fixture();
  const directory = await mkdtemp(join(tmpdir(), "cloudfn-files-crash-"));
  try {
    const store = await createLocalFileStore(directory);
    const session = await f.init();
    const row = (await getFileRow(f.db, scope, session.fileId))!;
    const temporary = join(directory, row.objectKey + ".tmp-" + crypto.randomUUID());
    await mkdir(resolve(temporary, ".."), { recursive: true, mode: 0o700 });
    await writeFile(temporary, new Uint8Array(512 * 1024), { mode: 0o600 });
    f.sqlite.prepare("UPDATE file_objects SET status='uploading',writer_done=0,expires_at='2000-01-01T00:00:00Z' WHERE id=?").run(row.id);
    const result = await reconcileFiles(f.db, store, { ...scope, limit: 20 });
    assert.equal(result.deleted, 1); assert.equal(result.fenced, 1);
    assert.equal((await store.head(row.objectKey))!.sealed, true);
    await assert.rejects(stat(temporary), (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT");
    assert.equal((await fileStats(f.db, scope)).count, 0);
    await rejects(store.putNew(row.objectKey, stream(new Uint8Array(5)), { size: 5, contentType: "application/octet-stream" }), "FILE_CONFLICT");
  } finally { f.sqlite.close(); await rm(directory, { recursive: true, force: true }); }
});
